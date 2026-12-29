import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { useI18n } from '../hooks/useI18n';
import type { PdfTextBlock } from '../lib/pdfBlocks';
import { pdfjs } from '../lib/pdfjs';
import { extractPageText } from '../lib/pdfText';
import {
  fitBlockTypography,
  sampleBlockBackground,
  type SampledBackground,
} from '../lib/textFit';

interface PdfPageCanvasProps {
  doc: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  active: boolean;
  placeholderWidth: number;
  placeholderHeight: number;
  searchQuery: string;
  showOverlay: boolean;
  blocks?: PdfTextBlock[];
  translatedMap?: Record<number, string>;
  translating: boolean;
  onPageText?: (page: number, text: string) => void;
  onPageMeasured?: (page: number, baseWidth: number, baseHeight: number) => void;
  onSelection?: (container: HTMLElement | null) => void;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function applyTextHighlights(container: HTMLElement, query: string) {
  const needle = query.trim();
  if (!needle) return;
  const regex = new RegExp(escapeRegExp(needle), 'gi');
  const spans = container.querySelectorAll('span');

  spans.forEach((span) => {
    const text = span.textContent ?? '';
    if (!text || !regex.test(text)) {
      regex.lastIndex = 0;
      return;
    }
    regex.lastIndex = 0;

    const fragment = document.createDocumentFragment();
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        fragment.appendChild(
          document.createTextNode(text.slice(lastIndex, match.index)),
        );
      }
      const mark = document.createElement('mark');
      mark.className = 'rounded-[2px] bg-[#f5b700]/45 text-transparent';
      mark.textContent = match[0];
      fragment.appendChild(mark);
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < text.length) {
      fragment.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
    span.textContent = '';
    span.appendChild(fragment);
  });
}

function clearHighlights(container: HTMLElement) {
  const marks = container.querySelectorAll('mark');
  if (marks.length === 0) return;
  marks.forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    parent.replaceChild(document.createTextNode(mark.textContent ?? ''), mark);
    parent.normalize();
  });
}

interface AdaptiveTranslatedBlockProps {
  block: PdfTextBlock;
  translated: string;
  widthPx: number;
  heightPx: number;
  bgColor: string;
}

/**
 * Renders one translated overlay block and verifies its real WebView layout
 * height in `useLayoutEffect` before paint so justified CJK text never clips
 * against adjacent blocks regardless of zoom level or font metrics.
 */
function AdaptiveTranslatedBlock({
  block,
  translated,
  widthPx,
  heightPx,
  bgColor,
}: AdaptiveTranslatedBlockProps) {
  const elRef = useRef<HTMLDivElement | null>(null);

  const boxWidthPx = block.width * widthPx;
  const boxHeightPx = block.height * heightPx;
  const maxHeightPx = block.maxHeight * heightPx;
  const baseFontPx = block.fontRatio * heightPx;

  const initial = useMemo(
    () =>
      fitBlockTypography(
        translated,
        boxWidthPx,
        boxHeightPx,
        maxHeightPx,
        baseFontPx,
        block.kind,
        block.isBold,
        {
          lineCount: block.lineCount,
          fontStyle: block.fontStyle,
        },
      ),
    [
      translated,
      boxWidthPx,
      boxHeightPx,
      maxHeightPx,
      baseFontPx,
      block.kind,
      block.isBold,
      block.lineCount,
      block.fontStyle,
    ],
  );

  const [fitted, setFitted] = useState<{
    fontSize: number;
    lineHeight: number;
    clipped: boolean;
  }>(() => ({
    fontSize: initial.fontSize,
    lineHeight: initial.lineHeight,
    clipped: initial.clipped,
  }));

  useLayoutEffect(() => {
    const el = elRef.current;
    if (!el) return;

    let size = initial.fontSize;
    let lh = initial.lineHeight;
    el.style.fontSize = `${size}px`;
    el.style.lineHeight = String(lh);

    // If real WebKit glyph wrapping still overflows `maxHeightPx`, tighten
    // line-height first and then scale font size proportionally until it fits.
    if (el.scrollHeight > maxHeightPx + 1.5 && lh > initial.minLineHeight) {
      lh = initial.minLineHeight;
      el.style.lineHeight = String(lh);
    }

    for (let step = 0; step < 6; step += 1) {
      if (el.scrollHeight <= maxHeightPx + 1.5 || size <= initial.minFontSize) {
        break;
      }
      const ratio = Math.sqrt(maxHeightPx / Math.max(1, el.scrollHeight));
      const nextSize = Math.max(
        initial.minFontSize,
        Math.round(size * Math.min(0.95, ratio) * 10) / 10,
      );
      if (nextSize >= size) {
        size = Math.max(initial.minFontSize, Math.round((size - 0.3) * 10) / 10);
      } else {
        size = nextSize;
      }
      el.style.fontSize = `${size}px`;
    }

    const stillClipped = el.scrollHeight > maxHeightPx + 1.5;
    setFitted((prev) =>
      prev.fontSize === size &&
      prev.lineHeight === lh &&
      prev.clipped === stillClipped
        ? prev
        : { fontSize: size, lineHeight: lh, clipped: stillClipped },
    );
  }, [initial, maxHeightPx, translated, widthPx]);

  const shouldJustify =
    block.kind === 'paragraph' &&
    block.lineCount >= 2 &&
    block.align !== 'center';

  return (
    <div
      ref={elRef}
      title={block.text}
      style={{
        left: `${block.x * 100}%`,
        top: `${block.y * 100}%`,
        width: `${block.width * 100}%`,
        maxHeight: `${maxHeightPx}px`,
        fontSize: `${fitted.fontSize}px`,
        lineHeight: fitted.lineHeight,
        fontFamily: initial.fontFamily,
        backgroundColor: fitted.clipped ? bgColor : 'transparent',
      }}
      className={`pointer-events-auto absolute overflow-hidden select-text text-[#16181d] transition-shadow hover:z-20 hover:max-h-none hover:overflow-visible hover:rounded-[2px] hover:px-0.5 hover:shadow-[0_2px_10px_rgba(0,0,0,0.16)] ${
        block.kind === 'heading' || block.isBold
          ? 'font-semibold tracking-tight'
          : block.kind === 'caption'
            ? 'text-[#2f3540]'
            : 'font-normal'
      } ${block.isItalic ? 'italic' : ''} ${
        block.align === 'center'
          ? 'text-center'
          : shouldJustify
            ? 'text-justify'
            : 'text-left'
      }`}
    >
      {translated}
    </div>
  );
}

export default function PdfPageCanvas({
  doc,
  pageNumber,
  scale,
  active,
  placeholderWidth,
  placeholderHeight,
  searchQuery,
  showOverlay,
  blocks,
  translatedMap,
  translating,
  onPageText,
  onPageMeasured,
  onSelection,
}: PdfPageCanvasProps) {
  const { t } = useI18n();
  const pageBoxRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;

  const [renderedSize, setRenderedSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [canvasVersion, setCanvasVersion] = useState(0);
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;

    let cancelled = false;
    let renderTask: ReturnType<PDFPageProxy['render']> | null = null;
    let textLayer: InstanceType<typeof pdfjs.TextLayer> | null = null;

    setRendering(true);
    setRenderError(null);

    void (async () => {
      try {
        const pdfPage = await doc.getPage(pageNumber);
        if (cancelled) return;

        const baseViewport = pdfPage.getViewport({ scale: 1 });
        onPageMeasured?.(pageNumber, baseViewport.width, baseViewport.height);

        const viewport = pdfPage.getViewport({ scale });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const canvas = canvasRef.current;
        if (!canvas) return;

        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) {
          throw new Error(t.pdfCanvasError);
        }

        canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
        canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        setRenderedSize({ width: viewport.width, height: viewport.height });

        if (textLayerRef.current) {
          textLayerRef.current.replaceChildren();
          textLayerRef.current.style.setProperty(
            '--total-scale-factor',
            String(viewport.scale),
          );
        }

        renderTask = pdfPage.render({
          canvas,
          canvasContext: context,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        });
        await renderTask.promise;
        if (cancelled) return;
        setCanvasVersion((v) => v + 1);

        const textContent = await pdfPage.getTextContent();
        if (cancelled) return;

        onPageText?.(
          pageNumber,
          extractPageText(
            textContent.items as unknown as { str?: string; hasEOL?: boolean }[],
          ),
        );

        const layerHost = textLayerRef.current;
        if (layerHost) {
          layerHost.replaceChildren();
          layerHost.style.setProperty(
            '--total-scale-factor',
            String(viewport.scale),
          );
          textLayer = new pdfjs.TextLayer({
            textContentSource: textContent,
            container: layerHost,
            viewport,
          });
          await textLayer.render();
          if (!cancelled && searchQueryRef.current) {
            applyTextHighlights(layerHost, searchQueryRef.current);
          }
        }
      } catch (error: unknown) {
        if (cancelled) return;
        const name = (error as { name?: string })?.name;
        if (name === 'RenderingCancelledException' || name === 'AbortException') {
          return;
        }
        setRenderError(error instanceof Error ? error.message : String(error));
      } finally {
        if (!cancelled) setRendering(false);
      }
    })();

    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayer?.cancel();
    };
  }, [doc, pageNumber, scale, active, onPageText, onPageMeasured, t.pdfCanvasError]);

  useEffect(() => {
    const layerHost = textLayerRef.current;
    if (!layerHost || !active) return;
    clearHighlights(layerHost);
    if (searchQuery.trim()) {
      applyTextHighlights(layerHost, searchQuery);
    }
  }, [searchQuery, active]);

  const widthPx = renderedSize?.width ?? Math.round(placeholderWidth * scale);
  const heightPx = renderedSize?.height ?? Math.round(placeholderHeight * scale);

  // Sample exact page surface colors around each block from the rendered canvas
  // so masks blend seamlessly into white pages and shaded abstract boxes while
  // protecting colorful figures/plots from accidental overlays.
  const sampledBgByBlock = useMemo(() => {
    const map = new Map<number, SampledBackground>();
    const canvas = canvasRef.current;
    if (!showOverlay || !blocks || !canvas || canvasVersion === 0) return map;
    for (const block of blocks) {
      map.set(
        block.id,
        sampleBlockBackground(canvas, {
          x: block.x,
          y: block.y,
          width: block.width,
          height: block.height,
        }),
      );
    }
    return map;
  }, [showOverlay, blocks, canvasVersion]);

  const visibleBlocks = useMemo(() => {
    if (!showOverlay || !blocks || !translatedMap) return [];
    return blocks.filter((block) => {
      const translated = translatedMap[block.id];
      if (!translated) return false;
      // Protect short figure annotations sitting directly over colorful plots/images.
      const sampled = sampledBgByBlock.get(block.id);
      if (sampled?.isFigureSurface && block.lineCount <= 2 && block.kind !== 'caption') {
        return false;
      }
      return true;
    });
  }, [showOverlay, blocks, translatedMap, sampledBgByBlock]);

  const hasOverlayBlocks = visibleBlocks.length > 0;

  return (
    <div
      ref={pageBoxRef}
      style={{ width: `${widthPx}px`, height: `${heightPx}px` }}
      className="relative flex-none bg-white shadow-[0_6px_24px_rgba(0,0,0,0.32)]"
      onMouseUp={() => onSelection?.(pageBoxRef.current)}
      onKeyUp={() => onSelection?.(pageBoxRef.current)}
    >
      {active ? (
        <>
          <canvas ref={canvasRef} className="block" />
          <div
            ref={textLayerRef}
            className={`textLayer ${hasOverlayBlocks ? 'pointer-events-none' : ''}`}
          />

          {hasOverlayBlocks && (
            <>
              {/* Exact line-by-line erasure masks so figures, formulas, and margins stay untouched. */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-[3] overflow-hidden"
              >
                {visibleBlocks.map((block) => {
                  const bgColor =
                    sampledBgByBlock.get(block.id)?.color ?? '#ffffff';
                  const rects =
                    block.lineRects.length > 0
                      ? block.lineRects
                      : [
                          {
                            x: block.x,
                            y: block.y,
                            width: block.width,
                            height: block.height,
                          },
                        ];
                  return rects.map((rect, idx) => (
                    <div
                      key={`${block.id}-m-${idx}`}
                      style={{
                        left: `${Math.max(0, rect.x * 100 - 0.3)}%`,
                        top: `${Math.max(0, rect.y * 100 - 0.14)}%`,
                        width: `${Math.min(100, rect.width * 100 + 0.6)}%`,
                        height: `${rect.height * 100 + 0.28}%`,
                        backgroundColor: bgColor,
                      }}
                      className="absolute"
                    />
                  ));
                })}
              </div>

              {/* Typeset translated blocks clamped to collision-free bounds. */}
              <div className="pointer-events-none absolute inset-0 z-[4] overflow-hidden">
                {visibleBlocks.map((block) => {
                  const translated = translatedMap?.[block.id];
                  if (!translated) return null;
                  const bgColor =
                    sampledBgByBlock.get(block.id)?.color ?? '#ffffff';

                  return (
                    <AdaptiveTranslatedBlock
                      key={block.id}
                      block={block}
                      translated={translated}
                      widthPx={widthPx}
                      heightPx={heightPx}
                      bgColor={bgColor}
                    />
                  );
                })}
              </div>
            </>
          )}

          {rendering && (
            <div className="pointer-events-none absolute inset-0 z-[5] flex items-center justify-center bg-bg/55 text-xs font-medium text-fg">
              {t.rendering}
            </div>
          )}

          {renderError && (
            <div className="absolute inset-x-3 top-3 z-[6] rounded-md border border-danger bg-bg-raised px-2.5 py-1.5 text-xs text-danger">
              {renderError}
            </div>
          )}

          {showOverlay && translating && (
            <div className="pointer-events-none absolute top-2.5 right-2.5 z-[6] rounded-full border border-accent/50 bg-bg-raised/95 px-2.5 py-1 text-[11px] font-medium text-accent shadow-sm">
              {t.translatingPageNotice(pageNumber)}
            </div>
          )}
        </>
      ) : (
        <div className="flex h-full w-full items-center justify-center text-xs text-fg-dim/50">
          {t.pdfPageBadge(pageNumber)}
        </div>
      )}
    </div>
  );
}
