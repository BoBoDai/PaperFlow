import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';

import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  cancelRequest,
  downloadPdf,
  getPaperProgress,
  isTauri,
  nextRequestId,
  setPaperProgress,
} from '../api/ipc';
import { useI18n } from '../hooks/useI18n';
import { ipcErrorMessage } from '../lib/ipcError';
import { PDF_DOCUMENT_OPTIONS, pdfjs } from '../lib/pdfjs';
import { extractFullText, extractPage } from '../lib/pdfText';
import type { Paper, Summary } from '../types';
import AiPanel, { type AiPanelTab } from './AiPanel';
import PdfPane, { type PdfJumpRequest } from './PdfPane';

interface ReaderViewProps {
  paper: Paper;
  initialTab?: AiPanelTab;
  initialPage?: number | null;
  initialPdfBuffer?: ArrayBuffer | null;
  summary: Summary | null;
  summaryStream: string;
  summaryBusy: boolean;
  summaryError: string | null;
  onRetrySummary: () => void;
  onProgressSaved?: (paperId: string, page: number) => void;
  onClose: () => void;
}

type LoadStatus = 'loading' | 'ready' | 'error';

interface OutlineEntry {
  id: string;
  title: string;
  dest: string | unknown[] | null;
  depth: number;
}

interface RawOutlineNode {
  title?: string;
  dest?: string | unknown[] | null;
  items?: RawOutlineNode[];
}

const AI_MIN_WIDTH = 300;
const AI_DEFAULT_WIDTH = 380;
const AI_MIN_PDF_WIDTH = 420;
const AI_WIDTH_KEY = 'paperflow.reader.aiWidth.v1';

function clampAiWidth(width: number): number {
  const max = Math.max(AI_MIN_WIDTH, window.innerWidth - AI_MIN_PDF_WIDTH);
  return Math.min(Math.max(width, AI_MIN_WIDTH), max);
}

function loadAiWidth(): number {
  try {
    const stored = Number(window.localStorage.getItem(AI_WIDTH_KEY));
    if (Number.isFinite(stored) && stored > 0) return clampAiWidth(stored);
  } catch {
    // Storage may be unavailable; fall back to the default width.
  }
  return clampAiWidth(AI_DEFAULT_WIDTH);
}

function persistAiWidth(width: number): void {
  try {
    window.localStorage.setItem(AI_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // Storage may be unavailable; the width still applies for this session.
  }
}

function flattenOutline(
  nodes: RawOutlineNode[] | null | undefined,
  depth = 0,
  prefix = 'o',
): OutlineEntry[] {
  if (!nodes || nodes.length === 0) return [];
  const entries: OutlineEntry[] = [];
  nodes.forEach((node, index) => {
    const id = `${prefix}-${index}`;
    const title = (node.title ?? '').trim();
    if (title) {
      entries.push({
        id,
        title,
        dest: node.dest ?? null,
        depth,
      });
    }
    if (node.items && node.items.length > 0) {
      entries.push(...flattenOutline(node.items, depth + 1, id));
    }
  });
  return entries;
}

export default function ReaderView({
  paper,
  initialTab = 'chat',
  initialPage = null,
  initialPdfBuffer = null,
  summary,
  summaryStream,
  summaryBusy,
  summaryError,
  onRetrySummary,
  onProgressSaved,
  onClose,
}: ReaderViewProps) {
  const { t } = useI18n();
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [page, setPage] = useState(1);
  const [jumpRequest, setJumpRequest] = useState<PdfJumpRequest | null>(null);
  const [scale, setScale] = useState(1);
  const jumpSeqRef = useRef(0);

  const jumpToPage = useCallback((target: number) => {
    setPage(target);
    jumpSeqRef.current += 1;
    setJumpRequest({ page: target, seq: jumpSeqRef.current });
  }, []);
  const [status, setStatus] = useState<LoadStatus>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectionText, setSelectionText] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const [outline, setOutline] = useState<OutlineEntry[]>([]);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [aiWidth, setAiWidth] = useState(loadAiWidth);
  const aiWidthRef = useRef(aiWidth);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const pageTextCache = useRef(new Map<number, string>());
  const fullTextRef = useRef<string | null>(null);
  const fullTextPromiseRef = useRef<Promise<string> | null>(null);
  const progressLoadedRef = useRef(false);
  const lastPersistedPageRef = useRef<number | null>(null);
  const latestPageRef = useRef(1);
  latestPageRef.current = page;
  const paperRef = useRef(paper);
  paperRef.current = paper;
  const onProgressSavedRef = useRef(onProgressSaved);
  onProgressSavedRef.current = onProgressSaved;

  useEffect(() => {
    let cancelled = false;
    let loaded: PDFDocumentProxy | null = null;
    let loadingTask: ReturnType<typeof pdfjs.getDocument> | null = null;
    let downloadTaskId: string | null = null;

    setStatus('loading');
    setLoadError(null);
    setDoc(null);
    setNumPages(0);
    setPage(1);
    setJumpRequest(null);
    setScale(1);
    setSelectionText('');
    setOutline([]);
    setOutlineOpen(false);
    pageTextCache.current.clear();
    fullTextRef.current = null;
    fullTextPromiseRef.current = null;
    progressLoadedRef.current = false;
    lastPersistedPageRef.current = null;

    void (async () => {
      try {
        let data: Uint8Array;

        if (initialPdfBuffer) {
          data = new Uint8Array(initialPdfBuffer.slice(0));
        } else {
          if (!paper.pdf_url) {
            throw new Error(t.noPdfUrlError);
          }

          downloadTaskId = nextRequestId('pdf');
          const raw = (await downloadPdf(paper.pdf_url, downloadTaskId)) as
            | ArrayBuffer
            | number[];
          downloadTaskId = null;
          if (cancelled) return;

          data =
            raw instanceof ArrayBuffer
              ? new Uint8Array(raw)
              : Uint8Array.from(raw);
        }

        loadingTask = pdfjs.getDocument({
          data,
          ...PDF_DOCUMENT_OPTIONS,
        });
        loaded = await loadingTask.promise;

        if (cancelled) {
          void loadingTask.destroy();
          return;
        }

        let startPage = 1;
        if (
          initialPage != null &&
          initialPage >= 1 &&
          initialPage <= loaded.numPages
        ) {
          startPage = initialPage;
        } else if (isTauri()) {
          try {
            const savedPage = await getPaperProgress(paper.id);
            if (
              !cancelled &&
              savedPage != null &&
              savedPage >= 1 &&
              savedPage <= loaded.numPages
            ) {
              startPage = savedPage;
              lastPersistedPageRef.current = savedPage;
            }
          } catch {
            // Reading progress restoration is best-effort.
          }
        }
        if (cancelled) return;

        setDoc(loaded);
        setNumPages(loaded.numPages);
        setPage(startPage);
        if (startPage > 1) {
          jumpSeqRef.current += 1;
          setJumpRequest({ page: startPage, seq: jumpSeqRef.current });
        }
        progressLoadedRef.current = true;
        setStatus('ready');

        loaded
          .getOutline()
          .then((rawOutline) => {
            if (cancelled) return;
            setOutline(
              flattenOutline(rawOutline as RawOutlineNode[] | null),
            );
          })
          .catch(() => {
            // Outline is optional; ignore malformed outline trees.
          });
      } catch (error: unknown) {
        if (cancelled) return;
        setStatus('error');
        setLoadError(ipcErrorMessage(error));
      }
    })();

    return () => {
      cancelled = true;
      if (downloadTaskId) {
        void cancelRequest(downloadTaskId);
        downloadTaskId = null;
      }
      void loadingTask?.destroy();
    };
  }, [paper.id, paper.pdf_url, initialPdfBuffer, initialPage, reloadToken]);

  useEffect(() => {
    if (status !== 'ready' || !progressLoadedRef.current || !isTauri()) return;
    if (page < 1) return;
    const timer = window.setTimeout(() => {
      lastPersistedPageRef.current = page;
      void setPaperProgress(paper, page)
        .then(() => {
          onProgressSaved?.(paper.id, page);
        })
        .catch(() => {
          // Best-effort reading progress persistence.
        });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [paper, page, status, onProgressSaved]);

  // Flush the latest page immediately on unmount so closing the reader right
  // after scrolling never drops the last read page.
  useEffect(() => {
    return () => {
      if (!progressLoadedRef.current || !isTauri()) return;
      const finalPage = latestPageRef.current;
      if (finalPage < 1 || finalPage === lastPersistedPageRef.current) return;
      const currentPaper = paperRef.current;
      lastPersistedPageRef.current = finalPage;
      void setPaperProgress(currentPaper, finalPage)
        .then(() => {
          onProgressSavedRef.current?.(currentPaper.id, finalPage);
        })
        .catch(() => {
          // Best-effort flush on close.
        });
    };
  }, []);

  const clearSelection = useCallback(() => {
    setSelectionText('');
    window.getSelection()?.removeAllRanges();
  }, []);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (selectionText) {
        clearSelection();
        return;
      }
      onClose();
    };

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [selectionText, clearSelection, onClose]);

  const handlePageText = useCallback((pageNumber: number, text: string) => {
    pageTextCache.current.set(pageNumber, text);
  }, []);

  const getPageText = useCallback(
    async (pageNumber: number) => {
      const cached = pageTextCache.current.get(pageNumber);
      if (cached !== undefined) return cached;
      if (!doc) throw new Error(t.pdfNotLoadedError);

      const text = await extractPage(doc, pageNumber);
      pageTextCache.current.set(pageNumber, text);
      return text;
    },
    [doc, t.pdfNotLoadedError],
  );

  const getFullText = useCallback(
    (onProgress: (done: number, total: number) => void) => {
      if (fullTextRef.current !== null) {
        return Promise.resolve(fullTextRef.current);
      }
      if (!doc) {
        return Promise.reject(new Error(t.pdfNotLoadedError));
      }
      if (!fullTextPromiseRef.current) {
        fullTextPromiseRef.current = extractFullText(doc, onProgress)
          .then((text) => {
            fullTextRef.current = text;
            return text;
          })
          .finally(() => {
            fullTextPromiseRef.current = null;
          });
      }
      return fullTextPromiseRef.current;
    },
    [doc, t.pdfNotLoadedError],
  );

  const jumpToOutline = useCallback(
    async (entry: OutlineEntry) => {
      if (!doc || !entry.dest) return;
      try {
        const dest =
          typeof entry.dest === 'string'
            ? await doc.getDestination(entry.dest)
            : entry.dest;
        if (!Array.isArray(dest) || dest.length === 0) return;

        const target = dest[0];
        let targetPage: number | null = null;
        if (typeof target === 'number') {
          targetPage = target + 1;
        } else if (target && typeof target === 'object') {
          const index = await doc.getPageIndex(
            target as Parameters<PDFDocumentProxy['getPageIndex']>[0],
          );
          targetPage = index + 1;
        }

        if (targetPage && targetPage >= 1 && targetPage <= numPages) {
          jumpToPage(targetPage);
        }
      } catch {
        // Ignore broken PDF outline destinations.
      }
    },
    [doc, numPages, jumpToPage],
  );

  useEffect(() => {
    const handleResize = () => {
      const next = clampAiWidth(aiWidthRef.current);
      aiWidthRef.current = next;
      setAiWidth(next);
    };

    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      if (dragRef.current) {
        dragRef.current = null;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      }
    };
  }, []);

  const applyWidth = (width: number) => {
    const next = clampAiWidth(width);
    aiWidthRef.current = next;
    setAiWidth(next);
    return next;
  };

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragRef.current = { startX: event.clientX, startWidth: aiWidthRef.current };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const moveResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    applyWidth(drag.startWidth - (event.clientX - drag.startX));
  };

  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    persistAiWidth(aiWidthRef.current);
  };

  const resetAiWidth = () => {
    persistAiWidth(applyWidth(AI_DEFAULT_WIDTH));
  };

  const handleResizeKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const delta =
      event.key === 'ArrowLeft' ? 16 : event.key === 'ArrowRight' ? -16 : 0;
    if (delta === 0) return;

    event.preventDefault();
    persistAiWidth(applyWidth(aiWidthRef.current + delta));
  };

  const hasPdfSource = Boolean(initialPdfBuffer || paper.pdf_url);

  return (
    <div
      className="fixed inset-0 z-20 flex flex-col bg-bg"
      role="dialog"
      aria-modal="true"
      aria-label={t.readerAriaLabel}
    >
      <header className="flex items-center gap-3 border-b border-border bg-bg-raised px-4 py-2.5">
        {outline.length > 0 && (
          <button
            className={`rounded-md border px-2.5 py-1 text-xs ${
              outlineOpen
                ? 'border-accent text-accent'
                : 'border-border text-fg-dim hover:border-accent hover:text-accent'
            }`}
            onClick={() => setOutlineOpen((open) => !open)}
          >
            {t.outline}
          </button>
        )}
        <span className="min-w-0 flex-1 truncate font-semibold">
          {paper.title}
        </span>
        {initialPdfBuffer && (
          <span className="rounded-full border border-border px-2 py-0.5 text-[11px] text-fg-dim">
            {t.localPdfTag}
          </span>
        )}
        {status === 'ready' && (
          <span className="text-xs text-fg-dim">
            {t.pageProgress(page, numPages)}
          </span>
        )}
        <button
          className="rounded-md px-2 py-1 text-base text-fg-dim hover:bg-bg-hover hover:text-fg"
          onClick={onClose}
          aria-label={t.closeReaderAria}
        >
          ✕
        </button>
      </header>

      <div className="flex min-h-0 flex-1">
        {outlineOpen && outline.length > 0 && (
          <aside className="flex min-h-0 w-64 shrink-0 flex-col border-r border-border bg-bg-raised">
            <div className="shrink-0 border-b border-border px-3 py-2 text-[11px] font-medium uppercase tracking-[0.6px] text-fg-dim">
              {t.outline}
            </div>
            <nav className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2">
              {outline.map((entry) => (
                <button
                  key={entry.id}
                  className="block w-full truncate rounded-md py-1.5 pr-2 text-left text-xs leading-5 text-fg-dim hover:bg-bg-hover hover:text-fg"
                  style={{
                    paddingLeft: `${8 + Math.min(entry.depth, 4) * 12}px`,
                  }}
                  onClick={() => void jumpToOutline(entry)}
                  title={entry.title}
                >
                  {entry.title}
                </button>
              ))}
            </nav>
          </aside>
        )}

        <section className="flex min-h-0 min-w-0 flex-1 flex-col">
          {status === 'loading' && (
            <p className="px-4 py-6 text-[13px] text-fg-dim">
              {initialPdfBuffer ? t.parsingLocalPdf : t.downloadingPdf}
            </p>
          )}
          {status === 'error' && (
            <div className="m-5 rounded-lg border border-border bg-bg-raised px-4 py-3.5 text-[13px] text-fg-dim">
              <p className={hasPdfSource ? 'text-danger' : 'text-fg-dim'}>
                {hasPdfSource ? loadError : t.noPdfReaderNotice}
              </p>
              {hasPdfSource && !initialPdfBuffer && (
                <button
                  className="rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
                  onClick={() => setReloadToken((token) => token + 1)}
                >
                  {t.retry}
                </button>
              )}
            </div>
          )}
          {doc && (
            <PdfPane
              paperId={paper.id}
              doc={doc}
              numPages={numPages}
              page={page}
              jumpRequest={jumpRequest}
              scale={scale}
              onPageChange={setPage}
              onJumpToPage={jumpToPage}
              onScaleChange={setScale}
              onSelectionChange={setSelectionText}
              onPageText={handlePageText}
              getPageText={getPageText}
            />
          )}
        </section>

        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t.resizeAiPanelAria}
          aria-valuemin={AI_MIN_WIDTH}
          aria-valuemax={Math.max(
            AI_MIN_WIDTH,
            window.innerWidth - AI_MIN_PDF_WIDTH,
          )}
          aria-valuenow={Math.round(aiWidth)}
          tabIndex={0}
          className="group relative z-10 w-1.5 shrink-0 cursor-col-resize focus-visible:outline-none"
          onPointerDown={startResize}
          onPointerMove={moveResize}
          onPointerUp={endResize}
          onPointerCancel={endResize}
          onLostPointerCapture={endResize}
          onDoubleClick={resetAiWidth}
          onKeyDown={handleResizeKey}
        >
          <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border transition-colors group-hover:bg-accent group-focus-visible:bg-accent" />
        </div>

        <div
          style={{ width: `${aiWidth}px` }}
          className="flex min-h-0 shrink-0 flex-col"
        >
          <AiPanel
            paper={paper}
            initialTab={initialTab}
            summary={summary}
            summaryStream={summaryStream}
            summaryBusy={summaryBusy}
            summaryError={summaryError}
            onRetrySummary={onRetrySummary}
            currentPage={page}
            pdfReady={status === 'ready'}
            pdfFailed={status === 'error'}
            selectionText={selectionText}
            onClearSelection={clearSelection}
            onJumpToPage={jumpToPage}
            getPageText={getPageText}
            getFullText={getFullText}
          />
        </div>
      </div>
    </div>
  );
}
