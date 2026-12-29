import { useCallback, useEffect, useRef, useState } from 'react';

import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  cancelRequest,
  clearCachedPageTranslations,
  getCachedPageTranslations,
  isTauri,
  nextRequestId,
  translatePdfPage,
} from '../api/ipc';
import { ipcErrorMessage } from '../lib/ipcError';
import { extractPageBlocks, type PdfTextBlock } from '../lib/pdfBlocks';
import type { OutputLanguage, PageTranslationEngine } from '../types';

export type PdfViewMode = 'original' | 'overlay' | 'bilingual';

const ENGINE_STORAGE_KEY = 'paperflow.pdfTranslateEngine.v1';

function loadSavedEngine(): PageTranslationEngine {
  try {
    const raw = window.localStorage.getItem(ENGINE_STORAGE_KEY);
    if (raw === 'fast' || raw === 'llm') return raw;
  } catch {
    // Ignore storage errors.
  }
  return 'fast';
}

function saveEngine(engine: PageTranslationEngine): void {
  try {
    window.localStorage.setItem(ENGINE_STORAGE_KEY, engine);
  } catch {
    // Ignore storage errors.
  }
}

export function usePageTranslation(
  paperId: string,
  doc: PDFDocumentProxy | null,
  numPages: number,
  currentPage: number,
  language: OutputLanguage,
) {
  const [viewMode, setViewMode] = useState<PdfViewMode>('original');
  const [engine, setEngineState] =
    useState<PageTranslationEngine>(loadSavedEngine);
  const [blocksByPage, setBlocksByPage] = useState<
    Record<number, PdfTextBlock[]>
  >({});
  const [translationsByPage, setTranslationsByPage] = useState<
    Record<number, Record<number, string>>
  >({});
  const [completedPages, setCompletedPages] = useState<Set<number>>(
    () => new Set(),
  );
  const [translatingPages, setTranslatingPages] = useState<Set<number>>(
    () => new Set(),
  );
  const [translatingAll, setTranslatingAll] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const blocksRef = useRef<Record<number, PdfTextBlock[]>>({});
  const completedRef = useRef<Set<number>>(new Set());
  const inFlightTasksRef = useRef<Map<number, string>>(new Map());
  const sessionRef = useRef(0);
  const cacheReadyRef = useRef(false);
  const translatingAllRef = useRef(false);
  translatingAllRef.current = translatingAll;

  const setEngine = useCallback((next: PageTranslationEngine) => {
    saveEngine(next);
    setEngineState(next);
  }, []);

  const abortAllActive = useCallback(() => {
    sessionRef.current += 1;
    for (const taskId of inFlightTasksRef.current.values()) {
      void cancelRequest(taskId);
    }
    inFlightTasksRef.current.clear();
    setTranslatingPages(new Set());
    setTranslatingAll(false);
  }, []);

  // Reset per-paper / per-language / per-engine state and restore SQLite cache.
  useEffect(() => {
    abortAllActive();
    const session = sessionRef.current;
    cacheReadyRef.current = false;
    completedRef.current = new Set();
    setCompletedPages(new Set());
    setTranslationsByPage({});
    setError(null);

    if (!isTauri() || !paperId) {
      cacheReadyRef.current = true;
      return;
    }

    void (async () => {
      try {
        const cached = await getCachedPageTranslations(
          paperId,
          language,
          engine,
        );
        if (session !== sessionRef.current) return;
        const next: Record<number, Record<number, string>> = {};
        const done = new Set<number>();
        for (const entry of cached) {
          const map: Record<number, string> = {};
          for (const block of entry.blocks) {
            map[block.id] = block.text;
          }
          if (Object.keys(map).length > 0) {
            next[entry.page] = map;
            done.add(entry.page);
          }
        }
        completedRef.current = done;
        setCompletedPages(done);
        setTranslationsByPage(next);
      } catch {
        // Cache restoration is best-effort.
      } finally {
        if (session === sessionRef.current) {
          cacheReadyRef.current = true;
        }
      }
    })();

    return () => {
      abortAllActive();
    };
  }, [paperId, language, engine, abortAllActive]);

  // Clear extracted blocks only when switching to a different PDF document.
  useEffect(() => {
    blocksRef.current = {};
    setBlocksByPage({});
  }, [paperId, doc]);

  const ensureBlocks = useCallback(
    async (pageNumber: number): Promise<PdfTextBlock[]> => {
      const existing = blocksRef.current[pageNumber];
      if (existing !== undefined) return existing;
      if (!doc || pageNumber < 1 || pageNumber > numPages) return [];

      const page = await doc.getPage(pageNumber);
      const extracted = await extractPageBlocks(page);
      blocksRef.current = { ...blocksRef.current, [pageNumber]: extracted };
      setBlocksByPage((current) => ({ ...current, [pageNumber]: extracted }));
      return extracted;
    },
    [doc, numPages],
  );

  const translatePage = useCallback(
    async (pageNumber: number, force = false): Promise<void> => {
      if (!doc || !isTauri() || pageNumber < 1 || pageNumber > numPages) return;
      if (!force && completedRef.current.has(pageNumber)) {
        await ensureBlocks(pageNumber);
        return;
      }
      if (inFlightTasksRef.current.has(pageNumber)) return;

      const session = sessionRef.current;
      const taskId = nextRequestId(`page-tr-${pageNumber}`);
      inFlightTasksRef.current.set(pageNumber, taskId);
      setTranslatingPages(new Set(inFlightTasksRef.current.keys()));
      setError(null);

      try {
        const blocks = await ensureBlocks(pageNumber);
        if (session !== sessionRef.current) return;

        if (blocks.length === 0) {
          completedRef.current = new Set(completedRef.current).add(pageNumber);
          setCompletedPages(new Set(completedRef.current));
          setTranslationsByPage((current) => ({ ...current, [pageNumber]: {} }));
          return;
        }

        if (force) {
          setTranslationsByPage((current) => ({ ...current, [pageNumber]: {} }));
        }

        const result = await translatePdfPage(
          {
            paper_id: paperId,
            page: pageNumber,
            blocks: blocks.map((block) => ({ id: block.id, text: block.text })),
            language,
            engine,
          },
          (block) => {
            if (session !== sessionRef.current) return;
            setTranslationsByPage((current) => ({
              ...current,
              [pageNumber]: {
                ...(current[pageNumber] ?? {}),
                [block.id]: block.text,
              },
            }));
          },
          taskId,
        );
        if (session !== sessionRef.current) return;

        const map: Record<number, string> = {};
        for (const item of result.blocks) {
          map[item.id] = item.text;
        }
        completedRef.current = new Set(completedRef.current).add(pageNumber);
        setCompletedPages(new Set(completedRef.current));
        setTranslationsByPage((current) => ({ ...current, [pageNumber]: map }));
      } catch (e: unknown) {
        if (session !== sessionRef.current) return;
        const msg = ipcErrorMessage(e);
        // Ignore explicit cancellations triggered when scrolling away.
        if (!msg.includes('取消') && !msg.toLowerCase().includes('cancel')) {
          setError(msg);
        }
      } finally {
        if (inFlightTasksRef.current.get(pageNumber) === taskId) {
          inFlightTasksRef.current.delete(pageNumber);
        }
        if (session === sessionRef.current) {
          setTranslatingPages(new Set(inFlightTasksRef.current.keys()));
        }
      }
    },
    [doc, numPages, paperId, language, engine, ensureBlocks],
  );

  // Auto-translate the currently visible page when viewing translated/bilingual
  // modes. Avoids piling up unbounded concurrent LLM requests during rapid scroll.
  useEffect(() => {
    if (viewMode === 'original' || !doc || numPages === 0) return;
    const timer = window.setTimeout(() => {
      void (async () => {
        if (!cacheReadyRef.current) return;
        await ensureBlocks(currentPage);
        if (completedRef.current.has(currentPage)) return;
        if (translatingAllRef.current) return;

        // In LLM mode, cancel stale offscreen single-page requests instead of
        // spawning multiple slow CLI/LLM processes simultaneously.
        if (engine === 'llm') {
          for (const [otherPage, otherTask] of inFlightTasksRef.current) {
            if (otherPage !== currentPage) {
              void cancelRequest(otherTask);
              inFlightTasksRef.current.delete(otherPage);
            }
          }
          setTranslatingPages(new Set(inFlightTasksRef.current.keys()));
        }

        await translatePage(currentPage, false);
      })();
    }, 220);
    return () => window.clearTimeout(timer);
  }, [
    viewMode,
    doc,
    numPages,
    currentPage,
    engine,
    completedPages,
    ensureBlocks,
    translatePage,
  ]);

  // Ensure layout blocks are extracted for nearby cached pages so cached
  // SQLite translations render immediately as you scroll.
  useEffect(() => {
    if (viewMode === 'original' || !doc || numPages === 0) return;
    const start = Math.max(1, currentPage - 1);
    const end = Math.min(numPages, currentPage + 2);
    for (let p = start; p <= end; p += 1) {
      if (completedRef.current.has(p) && blocksRef.current[p] === undefined) {
        void ensureBlocks(p);
      }
    }
  }, [viewMode, doc, numPages, currentPage, completedPages, ensureBlocks]);

  const translateAll = useCallback(async () => {
    if (!doc || !isTauri() || numPages === 0 || translatingAll) return;
    if (viewMode === 'original') {
      setViewMode('overlay');
    }

    const session = sessionRef.current;
    setTranslatingAll(true);
    setError(null);

    const queue: number[] = [];
    for (let p = currentPage; p <= numPages; p += 1) {
      if (!completedRef.current.has(p)) queue.push(p);
    }
    for (let p = 1; p < currentPage; p += 1) {
      if (!completedRef.current.has(p)) queue.push(p);
    }

    // Fast engine handles 3 pages concurrently cleanly; LLM runs 1 page at a time
    // to prevent spawning competing local CLI processes or triggering API 429s.
    const concurrency = engine === 'fast' ? 3 : 1;
    let cursor = 0;
    const worker = async () => {
      while (session === sessionRef.current) {
        const index = cursor;
        cursor += 1;
        const pageNumber = queue[index];
        if (pageNumber === undefined) break;
        await translatePage(pageNumber, false);
      }
    };

    try {
      const workers = Array.from(
        { length: Math.min(concurrency, Math.max(1, queue.length)) },
        () => worker(),
      );
      await Promise.all(workers);
    } finally {
      if (session === sessionRef.current) {
        setTranslatingAll(false);
      }
    }
  }, [doc, numPages, currentPage, translatingAll, viewMode, engine, translatePage]);

  const clearCache = useCallback(async () => {
    abortAllActive();
    completedRef.current = new Set();
    setCompletedPages(new Set());
    setTranslationsByPage({});
    setError(null);
    if (isTauri() && paperId) {
      try {
        await clearCachedPageTranslations(paperId, language, engine);
      } catch (e: unknown) {
        setError(ipcErrorMessage(e));
      }
    }
  }, [abortAllActive, paperId, language, engine]);

  return {
    viewMode,
    setViewMode,
    engine,
    setEngine,
    blocksByPage,
    translationsByPage,
    translatingPages,
    translatingAll,
    translatedCount: completedPages.size,
    error,
    translatePage,
    translateAll,
    stopTranslation: abortAllActive,
    clearCache,
  };
}
