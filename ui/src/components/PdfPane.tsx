import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useI18n } from '../hooks/useI18n';
import {
  usePageTranslation,
  type PdfViewMode,
} from '../hooks/usePageTranslation';
import PdfPageCanvas from './PdfPageCanvas';

export interface PdfJumpRequest {
  page: number;
  seq: number;
}

interface PdfPaneProps {
  paperId: string;
  doc: PDFDocumentProxy;
  numPages: number;
  page: number;
  jumpRequest: PdfJumpRequest | null;
  scale: number;
  onPageChange: (page: number) => void;
  onJumpToPage: (page: number) => void;
  onScaleChange: (scale: number) => void;
  onSelectionChange: (text: string) => void;
  onPageText: (page: number, text: string) => void;
  getPageText: (page: number) => Promise<string>;
}

const MIN_SCALE = 0.45;
const MAX_SCALE = 2.5;
const SCALE_STEP = 0.15;
const MAX_SEARCH_PAGES = 150;
const RENDER_BUFFER_PAGES = 2;
const DEFAULT_BASE_WIDTH = 612;
const DEFAULT_BASE_HEIGHT = 792;

interface SearchHit {
  page: number;
  count: number;
}

function clampScale(value: number): number {
  return Math.round(Math.min(MAX_SCALE, Math.max(MIN_SCALE, value)) * 100) / 100;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  const lower = haystack.toLowerCase();
  const target = needle.toLowerCase();
  let count = 0;
  let pos = 0;
  while ((pos = lower.indexOf(target, pos)) !== -1) {
    count += 1;
    pos += target.length;
  }
  return count;
}

export default function PdfPane({
  paperId,
  doc,
  numPages,
  page,
  jumpRequest,
  scale,
  onPageChange,
  onJumpToPage,
  onScaleChange,
  onSelectionChange,
  onPageText,
  getPageText,
}: PdfPaneProps) {
  const { translationLanguage, t } = useI18n();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const pageSlotRefs = useRef(new Map<number, HTMLDivElement>());
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchRequestRef = useRef(0);
  const programmaticScrollUntilRef = useRef(0);
  const scrollRafRef = useRef<number | null>(null);
  const currentPageRef = useRef(page);
  currentPageRef.current = page;

  const [pageInput, setPageInput] = useState(String(page));
  const [pageDims, setPageDims] = useState<
    Record<number, { width: number; height: number }>
  >({});
  const [defaultDims, setDefaultDims] = useState({
    width: DEFAULT_BASE_WIDTH,
    height: DEFAULT_BASE_HEIGHT,
  });

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeSearchQuery, setActiveSearchQuery] = useState('');
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [searchHitIndex, setSearchHitIndex] = useState(0);

  const translation = usePageTranslation(
    paperId,
    doc,
    numPages,
    page,
    translationLanguage,
  );

  // Measure page 1 dimensions immediately so placeholder heights match the real PDF.
  useEffect(() => {
    let cancelled = false;
    setPageDims({});
    void doc
      .getPage(1)
      .then((firstPage) => {
        if (cancelled) return;
        const vp = firstPage.getViewport({ scale: 1 });
        setDefaultDims({ width: vp.width, height: vp.height });
        setPageDims({ 1: { width: vp.width, height: vp.height } });
      })
      .catch(() => {
        // Keep US Letter defaults if page 1 measurement fails.
      });
    return () => {
      cancelled = true;
    };
  }, [doc]);

  useEffect(() => {
    setPageInput(String(page));
  }, [page]);

  const handlePageMeasured = useCallback(
    (pageNumber: number, width: number, height: number) => {
      setPageDims((current) => {
        const existing = current[pageNumber];
        if (
          existing &&
          Math.abs(existing.width - width) < 0.5 &&
          Math.abs(existing.height - height) < 0.5
        ) {
          return current;
        }
        return { ...current, [pageNumber]: { width, height } };
      });
    },
    [],
  );

  const scrollToPageSlot = useCallback((targetPage: number, instant = false) => {
    const container = scrollContainerRef.current;
    const slot = pageSlotRefs.current.get(targetPage);
    if (!container || !slot) return;
    programmaticScrollUntilRef.current = Date.now() + 450;
    const top = Math.max(0, slot.offsetTop - 16);
    container.scrollTo({
      top,
      behavior: instant ? 'auto' : 'smooth',
    });
  }, []);

  // Respond to explicit page jumps (toolbar buttons, page input, outline, notes, restored progress).
  useEffect(() => {
    if (!jumpRequest) return;
    const target = Math.min(numPages, Math.max(1, jumpRequest.page));
    const raf = window.requestAnimationFrame(() => {
      scrollToPageSlot(target, true);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [jumpRequest, numPages, scrollToPageSlot]);

  // Track which page is centered/most visible during continuous scrolling.
  const handleScroll = useCallback(() => {
    if (Date.now() < programmaticScrollUntilRef.current) return;
    if (scrollRafRef.current !== null) return;

    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const container = scrollContainerRef.current;
      if (!container) return;

      const anchorY = container.scrollTop + container.clientHeight * 0.28;
      let bestPage = currentPageRef.current;
      let bestDist = Number.POSITIVE_INFINITY;

      for (let p = 1; p <= numPages; p += 1) {
        const slot = pageSlotRefs.current.get(p);
        if (!slot) continue;
        const top = slot.offsetTop;
        const bottom = top + slot.offsetHeight;
        if (anchorY >= top && anchorY <= bottom) {
          bestPage = p;
          break;
        }
        const dist = Math.min(Math.abs(anchorY - top), Math.abs(anchorY - bottom));
        if (dist < bestDist) {
          bestDist = dist;
          bestPage = p;
        }
      }

      if (bestPage !== currentPageRef.current) {
        onPageChange(bestPage);
      }
    });
  }, [numPages, onPageChange]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  const closeSearch = useCallback(() => {
    searchRequestRef.current += 1;
    setSearchOpen(false);
    setSearchQuery('');
    setActiveSearchQuery('');
    setSearchHits([]);
    setSearchHitIndex(0);
    setSearchBusy(false);
  }, []);

  const runSearch = useCallback(
    async (raw: string) => {
      const needle = raw.trim();
      const requestId = ++searchRequestRef.current;
      setActiveSearchQuery(needle);

      if (!needle) {
        setSearchHits([]);
        setSearchHitIndex(0);
        setSearchBusy(false);
        return;
      }

      setSearchBusy(true);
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
            onJumpToPage(targetHit.page);
          }
        } else {
          setSearchHitIndex(0);
        }
      } catch {
        // Ignore transient extraction failures during PDF search.
      } finally {
        if (requestId === searchRequestRef.current) {
          setSearchBusy(false);
        }
      }
    },
    [numPages, getPageText, page, onJumpToPage],
  );

  const stepSearch = useCallback(
    (delta: number) => {
      if (searchHits.length === 0) return;
      const nextIndex =
        (searchHitIndex + delta + searchHits.length) % searchHits.length;
      setSearchHitIndex(nextIndex);
      const hit = searchHits[nextIndex];
      if (hit) onJumpToPage(hit.page);
    },
    [searchHits, searchHitIndex, onJumpToPage],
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
          target.getAttribute('role') === 'separator' ||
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
          onJumpToPage(page - 1);
        }
      } else if (event.key === 'ArrowRight' || event.key === 'PageDown') {
        if (page < numPages) {
          event.preventDefault();
          onJumpToPage(page + 1);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () =>
      window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [
    page,
    numPages,
    scale,
    searchOpen,
    closeSearch,
    onJumpToPage,
    onScaleChange,
  ]);

  const fitWidthForMode = useCallback(
    (mode: PdfViewMode) => {
      const container = scrollContainerRef.current;
      const baseWidth = pageDims[page]?.width ?? defaultDims.width;
      if (!container || !baseWidth) return;
      const padding = mode === 'bilingual' ? 48 : 32;
      const columns = mode === 'bilingual' ? 2 : 1;
      const available = Math.max(240, (container.clientWidth - padding) / columns);
      onScaleChange(clampScale(available / baseWidth));
    },
    [page, pageDims, defaultDims.width, onScaleChange],
  );

  const switchViewMode = (nextMode: PdfViewMode) => {
    translation.setViewMode(nextMode);
    if (nextMode === 'bilingual') {
      const container = scrollContainerRef.current;
      const baseWidth = pageDims[page]?.width ?? defaultDims.width;
      if (container && baseWidth * scale * 2 + 48 > container.clientWidth) {
        fitWidthForMode('bilingual');
      }
    }
  };

  const commitPageInput = () => {
    const value = Number(pageInput);
    if (Number.isInteger(value) && value >= 1 && value <= numPages) {
      onJumpToPage(value);
    } else {
      setPageInput(String(page));
    }
  };

  const handleSelection = useCallback(
    (container: HTMLElement | null) => {
      const selection = window.getSelection();
      const range =
        selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
      const text = selection?.toString().replace(/\s+/g, ' ').trim() ?? '';

      if (
        !text ||
        !range ||
        !container?.contains(range.commonAncestorContainer)
      ) {
        onSelectionChange('');
        return;
      }

      onSelectionChange(text.slice(0, 20_000));
    },
    [onSelectionChange],
  );

  const pageNumbers = useMemo(
    () => Array.from({ length: numPages }, (_, idx) => idx + 1),
    [numPages],
  );

  const totalMatches = searchHits.reduce((sum, hit) => sum + hit.count, 0);
  const isTranslatingAny =
    translation.translatingAll || translation.translatingPages.size > 0;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-3 py-2 text-xs">
        <button
          className="shrink-0 whitespace-nowrap rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
          onClick={() => onJumpToPage(page - 1)}
          disabled={page <= 1}
        >
          {t.prevPage}
        </button>
        <input
          className="w-[46px] shrink-0 rounded-md border border-border bg-bg px-1.5 py-1 text-center text-fg outline-none focus:border-accent"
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
          onClick={() => onJumpToPage(page + 1)}
          disabled={page >= numPages}
        >
          {t.nextPage}
        </button>

        <div className="mx-1 flex shrink-0 items-center overflow-hidden rounded-md border border-border">
          {(
            [
              ['original', t.pdfModeOriginal],
              ['overlay', t.pdfModeOverlay],
              ['bilingual', t.pdfModeBilingual],
            ] as const
          ).map(([mode, label]) => (
            <button
              key={mode}
              className={`whitespace-nowrap px-2.5 py-1 text-xs transition-colors ${
                translation.viewMode === mode
                  ? 'bg-accent font-medium text-accent-fg'
                  : 'text-fg-dim hover:bg-bg-hover hover:text-fg'
              }`}
              onClick={() => switchViewMode(mode)}
            >
              {label}
            </button>
          ))}
        </div>

        <select
          className="max-w-[148px] shrink-0 truncate rounded-md border border-border bg-bg px-2 py-1 text-xs text-fg outline-none hover:border-accent focus:border-accent"
          value={translation.engineChoice}
          onChange={(event) => translation.setEngineChoice(event.target.value)}
          aria-label={t.translateEngineAria}
          title={
            translation.engine === 'fast'
              ? t.translateEngineFastTitle
              : t.translateEngineLlmTitle
          }
        >
          <option value="fast">{t.translateEngineFast}</option>
          {translation.providers.map((provider) => (
            <option key={provider.id} value={`llm:${provider.id}`}>
              {t.translateEngineProviderOption(
                provider.name || t.unnamedProvider,
              )}
            </option>
          ))}
        </select>

        {isTranslatingAny ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <span className="whitespace-nowrap text-[11.5px] text-accent">
              {t.translateAllProgress(translation.translatedCount, numPages)}
            </span>
            <button
              className="shrink-0 whitespace-nowrap rounded-md border border-danger px-2 py-1 text-xs text-danger hover:bg-danger/10"
              onClick={translation.stopTranslation}
            >
              {t.stop}
            </button>
          </div>
        ) : (
          <div className="flex shrink-0 items-center gap-1.5">
            {translation.translatedCount < numPages ? (
              <button
                className="shrink-0 whitespace-nowrap rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
                onClick={() => void translation.translateAll()}
              >
                {t.translateAllPages}
                {translation.translatedCount > 0
                  ? ` (${translation.translatedCount}/${numPages})`
                  : ''}
              </button>
            ) : (
              <span className="whitespace-nowrap text-[11.5px] text-ok">
                {t.translatedPagesBadge(translation.translatedCount, numPages)}
              </span>
            )}
            {translation.viewMode !== 'original' && (
              <button
                className="shrink-0 whitespace-nowrap rounded-md border border-border px-2 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
                onClick={() => void translation.translatePage(page, true)}
              >
                {t.retranslatePageBtn}
              </button>
            )}
          </div>
        )}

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
          className="shrink-0 whitespace-nowrap rounded-md border border-border px-2 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
          onClick={() => onScaleChange(clampScale(scale - SCALE_STEP))}
          disabled={scale <= MIN_SCALE}
          aria-label={t.zoomOutAria}
        >
          −
        </button>
        <button
          className="shrink-0 whitespace-nowrap rounded-md border border-border px-2 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
          onClick={() => onScaleChange(1)}
          title={t.resetZoomTitle}
        >
          {Math.round(scale * 100)}%
        </button>
        <button
          className="shrink-0 whitespace-nowrap rounded-md border border-border px-2 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
          onClick={() => onScaleChange(clampScale(scale + SCALE_STEP))}
          disabled={scale >= MAX_SCALE}
          aria-label={t.zoomInAria}
        >
          ＋
        </button>
        <button
          className="shrink-0 whitespace-nowrap rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
          onClick={() => fitWidthForMode(translation.viewMode)}
          title={t.fitWidthTitle}
        >
          {t.fitWidth}
        </button>
      </div>

      {translation.error && (
        <div className="mx-3 mt-2 flex items-center justify-between gap-2 rounded-lg border border-danger px-3 py-1.5 text-xs text-danger">
          <span className="min-w-0 flex-1 truncate">{translation.error}</span>
          <button
            className="shrink-0 rounded border border-danger px-2 py-0.5 text-[11px] hover:bg-danger/10"
            onClick={() => void translation.translatePage(page, true)}
          >
            {t.retry}
          </button>
        </div>
      )}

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
            className="shrink-0 whitespace-nowrap rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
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
            className="shrink-0 rounded-md border border-border px-2 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
            onClick={() => stepSearch(-1)}
            disabled={searchHits.length === 0}
            aria-label={t.prevMatchAria}
          >
            ↑
          </button>
          <button
            className="shrink-0 rounded-md border border-border px-2 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
            onClick={() => stepSearch(1)}
            disabled={searchHits.length === 0}
            aria-label={t.nextMatchAria}
          >
            ↓
          </button>
          <button
            className="shrink-0 rounded-md px-1.5 py-1 text-fg-dim hover:bg-bg-hover hover:text-fg"
            onClick={closeSearch}
            aria-label={t.closeFindAria}
          >
            ✕
          </button>
        </div>
      )}

      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="flex flex-1 flex-col items-center gap-4 overflow-auto bg-bg-hover p-4"
      >
        {pageNumbers.map((pageNumber) => {
          const dims = pageDims[pageNumber] ?? defaultDims;
          const active = Math.abs(pageNumber - page) <= RENDER_BUFFER_PAGES;
          const isTranslatingPage = translation.translatingPages.has(pageNumber);
          const blocks = translation.blocksByPage[pageNumber];
          const translatedMap = translation.translationsByPage[pageNumber];

          return (
            <div
              key={pageNumber}
              ref={(node) => {
                if (node) {
                  pageSlotRefs.current.set(pageNumber, node);
                } else {
                  pageSlotRefs.current.delete(pageNumber);
                }
              }}
              className="flex shrink-0 flex-col items-center gap-1"
            >
              {translation.viewMode === 'bilingual' ? (
                <div className="flex items-start gap-3">
                  <PdfPageCanvas
                    doc={doc}
                    pageNumber={pageNumber}
                    scale={scale}
                    active={active}
                    placeholderWidth={dims.width}
                    placeholderHeight={dims.height}
                    searchQuery={activeSearchQuery}
                    showOverlay={false}
                    translating={false}
                    onPageText={onPageText}
                    onPageMeasured={handlePageMeasured}
                    onSelection={handleSelection}
                  />
                  <PdfPageCanvas
                    doc={doc}
                    pageNumber={pageNumber}
                    scale={scale}
                    active={active}
                    placeholderWidth={dims.width}
                    placeholderHeight={dims.height}
                    searchQuery=""
                    showOverlay={true}
                    blocks={blocks}
                    translatedMap={translatedMap}
                    translating={isTranslatingPage}
                    onSelection={handleSelection}
                  />
                </div>
              ) : (
                <PdfPageCanvas
                  doc={doc}
                  pageNumber={pageNumber}
                  scale={scale}
                  active={active}
                  placeholderWidth={dims.width}
                  placeholderHeight={dims.height}
                  searchQuery={activeSearchQuery}
                  showOverlay={translation.viewMode === 'overlay'}
                  blocks={blocks}
                  translatedMap={translatedMap}
                  translating={isTranslatingPage}
                  onPageText={onPageText}
                  onPageMeasured={handlePageMeasured}
                  onSelection={handleSelection}
                />
              )}
              <span className="text-[11px] text-fg-dim/70">
                {t.pdfPageBadge(pageNumber)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
