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
import type { OutputLanguage } from '../types';

export type PdfViewMode = 'original' | 'overlay' | 'bilingual';

const CONCURRENT_PAGE_WORKERS = 2;

export function usePageTranslation(
  paperId: string,
  doc: PDFDocumentProxy | null,
  numPages: number,
  currentPage: number,
  language: OutputLanguage,
) {
  const [viewMode, setViewMode] = useState<PdfViewMode>('original');
  const [blocksByPage, setBlocksByPage] = useState<
    Record<number, PdfTextBlock[]>
  >({});
  const [translationsByPage, setTranslationsByPage] = useState<
    Record<number, Record<number, string>>
  >({});
  const [translatingPages, setTranslatingPages] = useState<Set<number>>(
    () => new Set(),
  );
  const [translatingAll, setTranslatingAll] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const blocksRef = useRef<Record<number, PdfTextBlock[]>>({});
  const translationsRef = useRef<Record<number, Record<number, string>>>({});
  const inFlightPagesRef = useRef<Set<number>>(new Set());
  const activeTaskIdsRef = useRef<Set<string>>(new Set());
  const sessionRef = useRef(0);
  const cacheReadyRef = useRef(false);

  const abortAllActive = useCallback(() => {
    sessionRef.current += 1;
    for (const taskId of activeTaskIdsRef.current) {
      void cancelRequest(taskId);
    }
    activeTaskIdsRef.current.clear();
    inFlightPagesRef.current.clear();
    setTranslatingPages(new Set());
    setTranslatingAll(false);
  }, []);

  // Reset per-paper / per-language state and restore all cached pages from SQLite.
  useEffect(() => {
    abortAllActive();
    const session = sessionRef.current;
    cacheReadyRef.current = false;
    blocksRef.current = {};
    translationsRef.current = {};
    setBlocksByPage({});
    setTranslationsByPage({});
    setError(null);

    if (!isTauri() || !paperId) {
      cacheReadyRef.current = true;
      return;
    }

    void (async () => {
      try {
        const cached = await getCachedPageTranslations(paperId, language);
        if (session !== sessionRef.current) return;
        const next: Record<number, Record<number, string>> = {};
        for (const entry of cached) {
          const map: Record<number, string> = {};
          for (const block of entry.blocks) {
            map[block.id] = block.text;
          }
          if (Object.keys(map).length > 0) {
            next[entry.page] = map;
          }
        }
        translationsRef.current = next;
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
  }, [paperId, language, abortAllActive]);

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
      if (!force && translationsRef.current[pageNumber]) {
        // Ensure layout blocks are extracted so cached translations can render.
        await ensureBlocks(pageNumber);
        return;
      }
      if (inFlightPagesRef.current.has(pageNumber)) return;

      const session = sessionRef.current;
      inFlightPagesRef.current.add(pageNumber);
      setTranslatingPages(new Set(inFlightPagesRef.current));
      setError(null);

      const taskId = nextRequestId(`page-tr-${pageNumber}`);
      activeTaskIdsRef.current.add(taskId);

      try {
        const blocks = await ensureBlocks(pageNumber);
        if (session !== sessionRef.current) return;

        if (blocks.length === 0) {
          // Record an empty map so we do not re-attempt image-only pages.
          translationsRef.current = {
            ...translationsRef.current,
            [pageNumber]: {},
          };
          setTranslationsByPage((current) => ({ ...current, [pageNumber]: {} }));
          return;
        }

        const result = await translatePdfPage(
          {
            paper_id: paperId,
            page: pageNumber,
            blocks: blocks.map((block) => ({ id: block.id, text: block.text })),
            language,
          },
          taskId,
        );
        if (session !== sessionRef.current) return;

        const map: Record<number, string> = {};
        for (const item of result.blocks) {
          map[item.id] = item.text;
        }
        translationsRef.current = {
          ...translationsRef.current,
          [pageNumber]: map,
        };
        setTranslationsByPage((current) => ({ ...current, [pageNumber]: map }));
      } catch (e: unknown) {
        if (session !== sessionRef.current) return;
        setError(ipcErrorMessage(e));
      } finally {
        activeTaskIdsRef.current.delete(taskId);
        inFlightPagesRef.current.delete(pageNumber);
        if (session === sessionRef.current) {
          setTranslatingPages(new Set(inFlightPagesRef.current));
        }
      }
    },
    [doc, numPages, paperId, language, ensureBlocks],
  );

  // When viewing translated/bilingual modes, auto-extract blocks & translate
  // the currently visible page if it isn't cached yet.
  useEffect(() => {
    if (viewMode === 'original' || !doc || numPages === 0) return;
    const timer = window.setTimeout(() => {
      void (async () => {
        // Wait briefly if initial SQLite cache fetch is still settling.
        if (!cacheReadyRef.current) return;
        await ensureBlocks(currentPage);
        if (!translationsRef.current[currentPage]) {
          await translatePage(currentPage, false);
        }
      })();
    }, 180);
    return () => window.clearTimeout(timer);
  }, [viewMode, doc, numPages, currentPage, ensureBlocks, translatePage]);

  // Also ensure layout blocks are extracted for visible cached pages so
  // cached translations from SQLite appear immediately when scrolling.
  useEffect(() => {
    if (viewMode === 'original' || !doc || numPages === 0) return;
    const start = Math.max(1, currentPage - 1);
    const end = Math.min(numPages, currentPage + 2);
    for (let p = start; p <= end; p += 1) {
      if (translationsRef.current[p] && blocksRef.current[p] === undefined) {
        void ensureBlocks(p);
      }
    }
  }, [viewMode, doc, numPages, currentPage, translationsByPage, ensureBlocks]);

  const translateAll = useCallback(async () => {
    if (!doc || !isTauri() || numPages === 0 || translatingAll) return;
    if (viewMode === 'original') {
      setViewMode('overlay');
    }

    const session = sessionRef.current;
    setTranslatingAll(true);
    setError(null);

    // Prioritize from the currently visible page forward, then wrap to page 1.
    const queue: number[] = [];
    for (let p = currentPage; p <= numPages; p += 1) {
      if (!translationsRef.current[p]) queue.push(p);
    }
    for (let p = 1; p < currentPage; p += 1) {
      if (!translationsRef.current[p]) queue.push(p);
    }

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
        { length: Math.min(CONCURRENT_PAGE_WORKERS, Math.max(1, queue.length)) },
        () => worker(),
      );
      await Promise.all(workers);
    } finally {
      if (session === sessionRef.current) {
        setTranslatingAll(false);
      }
    }
  }, [doc, numPages, currentPage, translatingAll, viewMode, translatePage]);

  const clearCache = useCallback(async () => {
    abortAllActive();
    translationsRef.current = {};
    setTranslationsByPage({});
    setError(null);
    if (isTauri() && paperId) {
      try {
        await clearCachedPageTranslations(paperId, language);
      } catch (e: unknown) {
        setError(ipcErrorMessage(e));
      }
    }
  }, [abortAllActive, paperId, language]);

  const translatedCount = Object.keys(translationsByPage).length;

  return {
    viewMode,
    setViewMode,
    blocksByPage,
    translationsByPage,
    translatingPages,
    translatingAll,
    translatedCount,
    error,
    translatePage,
    translateAll,
    stopTranslation: abortAllActive,
    clearCache,
  };
}
