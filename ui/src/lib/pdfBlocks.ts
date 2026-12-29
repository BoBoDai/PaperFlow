import type { PDFPageProxy } from 'pdfjs-dist';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';

import {
  buildPdfTextBlocks,
  clamp01,
  type NormalizedRect,
  type PdfBlockKind,
  type PdfTextBlock,
  type RawPdfTextItem,
} from './pdfBlocksCore.ts';
import { pdfjs } from './pdfjs';

export {
  buildPdfTextBlocks,
  type NormalizedRect,
  type PdfBlockKind,
  type PdfTextBlock,
  type RawPdfTextItem,
};

function isTextItem(item: unknown): item is TextItem {
  return (
    typeof item === 'object' &&
    item !== null &&
    'str' in item &&
    'transform' in item &&
    Array.isArray((item as TextItem).transform)
  );
}

/**
 * Extract normalized top-left bounding boxes for non-rotated text items on a
 * PDF.js page. Skips rotated text (such as vertical arXiv margin watermarks and
 * rotated plot y-axis labels) so figures and margins remain intact.
 */
export async function extractPageBlocks(
  page: PDFPageProxy,
): Promise<PdfTextBlock[]> {
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const pageWidth = Math.max(1, viewport.width);
  const pageHeight = Math.max(1, viewport.height);
  const rawItems: RawPdfTextItem[] = [];

  const styles = (content.styles ?? {}) as Record<
    string,
    { fontFamily?: string } | undefined
  >;

  for (const item of content.items) {
    if (!isTextItem(item)) continue;
    const text = item.str;
    if (!text || !text.trim()) continue;

    const m = pdfjs.Util.transform(viewport.transform, item.transform);
    const a = m[0] ?? 0;
    const b = m[1] ?? 0;
    const c = m[2] ?? 0;
    const d = m[3] ?? 0;
    const tx = m[4] ?? 0;
    const ty = m[5] ?? 0;

    // Skip rotated text (e.g., vertical arXiv sidebar stamps and y-axis labels).
    if (Math.abs(b) > Math.abs(a) * 0.25 && Math.abs(b) > 0.5) {
      continue;
    }

    const fontPx =
      Math.hypot(c, d) || Math.abs(item.height) || Math.hypot(a, b) || 10;
    const widthPx = Math.max(item.width, fontPx * 0.25);

    // Pad slightly vertically to cleanly capture ascenders and descenders (g/y/p/q).
    const left = clamp01(tx / pageWidth);
    const right = clamp01((tx + widthPx) / pageWidth);
    const top = clamp01((ty - fontPx * 0.9) / pageHeight);
    const bottom = clamp01((ty + fontPx * 0.28) / pageHeight);
    const fontHeight = Math.max(0.004, fontPx / pageHeight);

    if (right <= left || bottom <= top) continue;

    rawItems.push({
      left,
      top,
      right,
      bottom,
      fontHeight,
      text,
      fontName: item.fontName,
      fontFamily: styles[item.fontName]?.fontFamily,
    });
  }

  return buildPdfTextBlocks(rawItems);
}
