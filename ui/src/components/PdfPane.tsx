import { useCallback, useEffect, useRef, useState } from 'react';

import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { useI18n } from '../hooks/useI18n';
import { pdfjs } from '../lib/pdfjs';
import { extractPageText } from '../lib/pdfText';
import { ipcErrorMessage } from '../lib/ipcError';

interface PdfPaneProps {
  doc: PDFDocumentProxy;
  numPages: number;
  page: number;
  scale: number;
  onPageChange: (page: number) => void;
  onScaleChange: (scale: number) => void;
  onSelectionChange: (text: string) => void;
  onPageText: (page: number, text: string) => void;
  getPageText: (page: number) => Promise<string>;
}

interface SearchHit {
  page: number;
  count: number;
}

const MIN_SCALE = 0.6;
const MAX_SCALE = 2.5;
const SCALE_STEP = 0.15;
const MAX_SEARCH_PAGES = 400;

function clampScale(scale: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

function countOccurrences(haystack: string, needleLower: string): number {
  if (!needleLower) return 0;
  const lower = haystack.toLowerCase();
  let count = 0;
  let offset = 0;
  while (true) {
    const idx = lower.indexOf(needleLower, offset);
    if (idx === -1) break;
    count += 1;
    offset = idx + needleLower.length;
  }
  return count;
}

function applyTextHighlights(container: HTMLDivElement | null, query: string) {
  if (!container) return;
  const needle = query.trim().toLowerCase();
  const spans = container.querySelectorAll('span');
  for (const span of spans) {
    if (needle && (span.textContent ?? '').toLowerCase().includes(needle)) {
      span.style.backgroundColor = 'rgba(250, 204, 21, 0.38)';
      span.style.borderRadius = '2px';
    } else {
      span.style.backgroundColor = '';
      span.style.borderRadius = '';
    }
  }
}

export default function PdfPane({
  doc,
  numPages,
  page,
  scale,
  onPageChange,
  onScaleChange,
  onSelectionChange,
  onPageText,
  getPageText,
}: PdfPaneProps) {
  const { t } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const basePageWidthRef = useRef<number | null>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchRequestRef = useRef(0);
  const activeSearchQueryRef = useRef('');

  const [pageInput, setPageInput] = useState(String(page));
  const [rendering, setRendering] = useState(true);
  const [renderError, setRenderError] = useState<string | null>(null);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeSearchQuery, setActiveSearchQuery] = useState('');
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [searchHitIndex, setSearchHitIndex] = useState(0);

  useEffect(() => {
    setPageInput(String(page));
  }, [page]);

  // Reset search state when switching PDF documents.
  useEffect(() => {
    searchRequestRef.current += 1;
    setSearchOpen(false);
    setSearchQuery('');
    setActiveSearchQuery('');
    setSearchHits([]);
    setSearchHitIndex(0);
    setSearchBusy(false);
  }, [doc]);

  useEffect(() => {
    let cancelled = false;
    let textLayer: InstanceType<typeof pdfjs.TextLayer> | null = null;
    let loadedPage: Awaited<ReturnType<PDFDocumentProxy['getPage']>> | null =
      null;

    setRendering(true);
    setRenderError(null);

    void (async () => {
      try {
        const previousTask = renderTaskRef.current;
        if (previousTask) {
          previousTask.cancel();
          await previousTask.promise.catch(() => {});
          if (renderTaskRef.current === previousTask) {
            renderTaskRef.current = null;
          }
        }
        if (cancelled) return;

        const pdfPage = await doc.getPage(page);
        loadedPage = pdfPage;
        if (cancelled) return;

        const baseViewport = pdfPage.getViewport({ scale: 1 });
        basePageWidthRef.current = baseViewport.width;
        const viewport = pdfPage.getViewport({ scale });
        const canvas = canvasRef.current;
        const layer = textLayerRef.current;
        if (!canvas || !layer) return;

        const ratio = window.devicePixelRatio || 1;
        canvas.width = Math.floor(viewport.width * ratio);
        canvas.height = Math.floor(viewport.height * ratio);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;

        const context = canvas.getContext('2d');
        if (!context) throw new Error(t.pdfCanvasError);

        const renderTask = pdfPage.render({
          canvas,
          canvasContext: context,
          viewport,
          ...(ratio !== 1
            ? { transform: [ratio, 0, 0, ratio, 0, 0] }
            : {}),
        });
        renderTaskRef.current = renderTask;
        await renderTask.promise;

        if (cancelled) return;

        const textContent = await pdfPage.getTextContent();
        if (cancelled) return;

        layer.replaceChildren();
        layer.style.setProperty('--scale-factor', String(scale));
        layer.style.setProperty('--total-scale-factor', String(scale));
        textLayer = new pdfjs.TextLayer({
          textContentSource: textContent,
          container: layer,
          viewport,
        });
        await textLayer.render();
        if (cancelled) return;

        applyTextHighlights(layer, activeSearchQueryRef.current);

        onPageText(
          page,
          extractPageText(
            textContent.items as unknown as Array<{
              str?: string;
              hasEOL?: boolean;
            }>,
          ),
        );
      } catch (error: unknown) {
        if (cancelled) return;
        if (
          error instanceof Error &&
          error.name === 'RenderingCancelledException'
        ) {
          return;
        }
        setRenderError(ipcErrorMessage(error));
      } finally {
        if (!cancelled) setRendering(false);
      }
    })();

    return () => {
      cancelled = true;
      renderTaskRef.current?.cancel();
      textLayer?.cancel();
      loadedPage?.cleanup();
    };
  }, [doc, page, scale, onPageText]);

  // Re-apply highlights in place without re-rendering the PDF canvas.
  useEffect(() => {
    activeSearchQueryRef.current = activeSearchQuery;
    applyTextHighlights(textLayerRef.current, activeSearchQuery);
  }, [activeSearchQuery]);

  useEffect(() => {
    onSelectionChange('');
    window.getSelection()?.removeAllRanges();
  }, [page, scale, onSelectionChange]);

  const closeSearch = useCallback(() => {
    searchRequestRef.current += 1;
    setSearchOpen(false);
    setActiveSearchQuery('');
    setSearchHits([]);
    setSearchHitIndex(0);
    setSearchBusy(false);
  }, []);

  const runSearch = useCallback(
    async (raw: string) => {
      const trimmed = raw.trim();
      const requestId = ++searchRequestRef.current;

      if (!trimmed) {
        setActiveSearchQuery('');
        setSearchHits([]);
        setSearchHitIndex(0);
        setSearchBusy(false);
        return;
      }

      setActiveSearchQuery(trimmed);
      setSearchBusy(true);

      const needle = trimmed.toLowerCase();
      const hits: SearchHit[] = [];
      const limit = Math.min(numPages, MAX_SEARCH_PAGES);

      try {
        for (let pageNumber = 1; pageNumber <= limit; pageNumber += 1) {
          if (requestId !== searchRequestRef.current) return;
          const text = await getPageText(pageNumber);
          if (requestId !== searchRequestRef.current) return;
          const count = countOccurrences(text, needle);
          if (count > 0) {
            hits.push({ page: pageNumber, count });
          }
        }

        if (requestId !== searchRequestRef.current) return;
        setSearchHits(hits);
        if (hits.length > 0) {
          const nextIdx = Math.max(
            0,
            hits.findIndex((hit) => hit.page >= page),
          );
          setSearchHitIndex(nextIdx);
          const targetHit = hits[nextIdx];
          if (targetHit && targetHit.page !== page) {
            onPageChange(targetHit.page);
          }
        } else {
          setSearchHitIndex(0);
        }
      } finally {
        if (requestId === searchRequestRef.current) {
          setSearchBusy(false);
        }
      }
    },
    [numPages, getPageText, page, onPageChange],
  );

  const stepSearch = useCallback(
    (delta: number) => {
      if (searchHits.length === 0) return;
      const nextIndex =
        (searchHitIndex + delta + searchHits.length) % searchHits.length;
      setSearchHitIndex(nextIndex);
      const hit = searchHits[nextIndex];
      if (hit) onPageChange(hit.page);
    },
    [searchHits, searchHitIndex, onPageChange],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setSearchOpen(true);
        window.setTimeout(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        }, 0);
        return;
      }

      if (event.key === 'Escape' && searchOpen) {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeSearch();
        return;
      }

      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (event.metaKey || event.ctrlKey) {
        if (event.key === '=' || event.key === '+') {
          event.preventDefault();
          onScaleChange(clampScale(scale + SCALE_STEP));
        } else if (event.key === '-') {
          event.preventDefault();
          onScaleChange(clampScale(scale - SCALE_STEP));
        } else if (event.key === '0') {
          event.preventDefault();
          onScaleChange(1);
        }
        return;
      }

      if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        if (page > 1) {
          event.preventDefault();
          onPageChange(page - 1);
        }
      } else if (event.key === 'ArrowRight' || event.key === 'PageDown') {
        if (page < numPages) {
          event.preventDefault();
          onPageChange(page + 1);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () =>
      window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [page, numPages, scale, searchOpen, closeSearch, onPageChange, onScaleChange]);

  const fitWidth = () => {
    const container = scrollContainerRef.current;
    const baseWidth = basePageWidthRef.current;
    if (!container || !baseWidth) return;
    const available = Math.max(240, container.clientWidth - 32);
    onScaleChange(clampScale(available / baseWidth));
  };

  const commitPageInput = () => {
    const value = Number(pageInput);
    if (Number.isInteger(value) && value >= 1 && value <= numPages) {
      onPageChange(value);
    } else {
      setPageInput(String(page));
    }
  };

  const handleSelection = () => {
    const selection = window.getSelection();
    const range =
      selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    const text = selection?.toString().replace(/\s+/g, ' ').trim() ?? '';

    if (
      !text ||
      !range ||
      !pageRef.current?.contains(range.commonAncestorContainer)
    ) {
      onSelectionChange('');
      return;
    }

    onSelectionChange(text.slice(0, 20_000));
  };

  const totalMatches = searchHits.reduce((sum, hit) => sum + hit.count, 0);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-3 py-2 text-xs">
        <button
          className="shrink-0 whitespace-nowrap rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
          onClick={() => onPageChange(page - 1)}
          disabled={page <= 1}
        >
          {t.prevPage}
        </button>
        <input
          className="w-[48px] shrink-0 rounded-md border border-border bg-bg px-1.5 py-1 text-center text-fg outline-none focus:border-accent"
          value={pageInput}
          onChange={(event) =>
            setPageInput(event.target.value.replace(/[^\d]/g, ''))
          }
          onBlur={commitPageInput}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commitPageInput();
          }}
          aria-label={t.pageNumberAria}
        />
        <span className="shrink-0 whitespace-nowrap text-xs text-fg-dim">
          / {numPages}
        </span>
        <button
          className="shrink-0 whitespace-nowrap rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
          onClick={() => onPageChange(page + 1)}
          disabled={page >= numPages}
        >
          {t.nextPage}
        </button>

        <span className="flex-1" />

        <button
          className={`shrink-0 whitespace-nowrap rounded-md border px-2.5 py-1 text-xs ${
            searchOpen
              ? 'border-accent text-accent'
              : 'border-border text-fg-dim hover:border-accent hover:text-accent'
          }`}
          onClick={() => {
            if (searchOpen) {
              closeSearch();
            } else {
              setSearchOpen(true);
              window.setTimeout(() => searchInputRef.current?.focus(), 0);
            }
          }}
          title={t.findTooltip}
        >
          {t.findAction}
        </button>

        <button
          className="shrink-0 whitespace-nowrap rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
          onClick={() => onScaleChange(clampScale(scale - SCALE_STEP))}
          disabled={scale <= MIN_SCALE}
          aria-label={t.zoomOutAria}
        >
          −
        </button>
        <button
          className="shrink-0 whitespace-nowrap rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
          onClick={() => onScaleChange(1)}
          title={t.resetZoomTitle}
        >
          {Math.round(scale * 100)}%
        </button>
        <button
          className="shrink-0 whitespace-nowrap rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
          onClick={() => onScaleChange(clampScale(scale + SCALE_STEP))}
          disabled={scale >= MAX_SCALE}
          aria-label={t.zoomInAria}
        >
          ＋
        </button>
        <button
          className="shrink-0 whitespace-nowrap rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
          onClick={fitWidth}
          title={t.fitWidthTitle}
        >
          {t.fitWidth}
        </button>
      </div>

      {searchOpen && (
        <div className="flex items-center gap-2 border-b border-border bg-bg-raised px-3 py-1.5 text-xs">
          <input
            ref={searchInputRef}
            className="min-w-0 flex-1 rounded-md border border-border bg-bg px-2.5 py-1 text-xs text-fg outline-none focus:border-accent"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (
                  searchQuery.trim() === activeSearchQuery &&
                  searchHits.length > 0
                ) {
                  stepSearch(event.shiftKey ? -1 : 1);
                } else {
                  void runSearch(searchQuery);
                }
              }
            }}
            placeholder={t.pdfSearchPlaceholder}
            spellCheck={false}
          />
          <button
            className="rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
            onClick={() => void runSearch(searchQuery)}
            disabled={searchBusy || !searchQuery.trim()}
          >
            {searchBusy ? t.pdfSearching : t.findAction}
          </button>
          {activeSearchQuery && !searchBusy && (
            <span className="shrink-0 text-fg-dim">
              {searchHits.length > 0
                ? t.pdfSearchMatches(
                    searchHitIndex + 1,
                    searchHits.length,
                    totalMatches,
                  )
                : t.pdfSearchNoMatches}
            </span>
          )}
          <button
            className="rounded-md border border-border px-2 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
            onClick={() => stepSearch(-1)}
            disabled={searchHits.length === 0}
            aria-label={t.prevMatchAria}
          >
            ↑
          </button>
          <button
            className="rounded-md border border-border px-2 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
            onClick={() => stepSearch(1)}
            disabled={searchHits.length === 0}
            aria-label={t.nextMatchAria}
          >
            ↓
          </button>
          <button
            className="rounded-md px-1.5 py-1 text-fg-dim hover:bg-bg-hover hover:text-fg"
            onClick={closeSearch}
            aria-label={t.closeFindAria}
          >
            ✕
          </button>
        </div>
      )}

      {renderError && (
        <div className="mx-3 my-2 rounded-lg border border-danger px-3 py-2 text-[12.5px] text-danger">
          {renderError}
        </div>
      )}

      <div
        ref={scrollContainerRef}
        className="flex flex-1 items-start justify-center overflow-auto bg-bg-hover p-4"
        onMouseUp={handleSelection}
        onKeyUp={handleSelection}
      >
        <div
          className="relative flex-none bg-white shadow-[0_6px_24px_rgba(0,0,0,0.45)]"
          ref={pageRef}
        >
          <canvas ref={canvasRef} className="block" />
          <div ref={textLayerRef} className="textLayer" />
          {rendering && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[rgba(18,20,26,0.35)] text-xs text-fg">
              {t.rendering}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
