import { useEffect, useRef, useState } from 'react';

import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { useI18n } from '../hooks/useI18n';
import type { PdfTextBlock } from '../lib/pdfBlocks';
import { pdfjs } from '../lib/pdfjs';
import { extractPageText } from '../lib/pdfText';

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

/**
 * Estimate a comfortable font size in pixels so the translated paragraph fits
 * cleanly inside its original PDF bounding box without spilling over adjacent
 * columns or figures.
 */
function computeFittedFontSize(
  text: string,
  boxWidthPx: number,
  boxHeightPx: number,
  baseFontPx: number,
  kind: PdfTextBlock['kind'],
): number {
  const minFont = Math.max(8.5, baseFontPx * 0.66);
  const maxFont = Math.min(28, Math.max(10, baseFontPx * 1.04));
  let font = Math.min(maxFont, Math.max(minFont, baseFontPx * 0.94));

  // Estimate visual em-width: CJK chars ≈ 1.0em, Latin/digits ≈ 0.56em.
  let emUnits = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    emUnits += code > 0x2e80 ? 1.02 : 0.56;
  }

  const usableWidth = Math.max(24, boxWidthPx - 4);
  const lineHeightFactor = kind === 'heading' ? 1.2 : 1.28;
  const maxUsableHeight = Math.max(font * lineHeightFactor, boxHeightPx + 4);

  // Shrink gradually if estimated wrapped height exceeds the original box.
  for (let step = 0; step < 6; step += 1) {
    const charsPerLine = Math.max(1, usableWidth / font);
    const estimatedLines = Math.ceil(emUnits / charsPerLine);
    const estimatedHeight = estimatedLines * font * lineHeightFactor;
    if (estimatedHeight <= maxUsableHeight || font <= minFont) break;
    const ratio = Math.sqrt(maxUsableHeight / estimatedHeight);
    font = Math.max(minFont, font * Math.min(0.92, Math.max(0.76, ratio)));
  }

  return Math.round(font * 10) / 10;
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

        const context = canvas.getContext('2d');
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
  const hasOverlayBlocks =
    showOverlay &&
    blocks &&
    blocks.length > 0 &&
    translatedMap &&
    Object.keys(translatedMap).length > 0;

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
            <div className="pointer-events-none absolute inset-0 z-[4] overflow-hidden">
              {blocks.map((block) => {
                const translated = translatedMap[block.id];
                if (!translated) return null;

                const boxWidthPx = block.width * widthPx;
                const boxHeightPx = block.height * heightPx;
                const baseFontPx = block.fontRatio * heightPx;
                const fontSize = computeFittedFontSize(
                  translated,
                  boxWidthPx,
                  boxHeightPx,
                  baseFontPx,
                  block.kind,
                );

                return (
                  <div
                    key={block.id}
                    title={block.text}
                    style={{
                      left: `${Math.max(0, block.x * 100 - 0.35)}%`,
                      top: `${Math.max(0, block.y * 100 - 0.15)}%`,
                      width: `${Math.min(100, block.width * 100 + 0.7)}%`,
                      minHeight: `${block.height * 100 + 0.35}%`,
                      fontSize: `${fontSize}px`,
                      lineHeight: block.kind === 'heading' ? 1.2 : 1.28,
                    }}
                    className={`pointer-events-auto absolute select-text rounded-[2px] bg-white px-[2px] py-px text-[#1a1d24] transition-shadow hover:z-20 hover:shadow-[0_2px_10px_rgba(0,0,0,0.18)] ${
                      block.kind === 'heading'
                        ? 'font-semibold tracking-tight'
                        : block.kind === 'caption'
                          ? 'text-[#374151]'
                          : 'font-normal'
                    }`}
                  >
                    {translated}
                  </div>
                );
              })}
            </div>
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
