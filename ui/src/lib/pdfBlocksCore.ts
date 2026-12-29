/** Raw text box normalized to [0..1] page coordinates (origin at top-left). */
export interface RawPdfTextItem {
  left: number;
  top: number;
  right: number;
  bottom: number;
  fontHeight: number;
  text: string;
}

export type PdfBlockKind = 'heading' | 'paragraph' | 'caption';

/** Layout-grouped translatable text block in normalized [0..1] page coordinates. */
export interface PdfTextBlock {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Median line font height as a fraction of total page height. */
  fontRatio: number;
  /** Number of visual lines merged into this block. */
  lineCount: number;
  text: string;
  kind: PdfBlockKind;
}

interface VisualLine {
  left: number;
  top: number;
  right: number;
  bottom: number;
  fontHeight: number;
  text: string;
}

const HEADING_RE =
  /^(?:[A-Z]\.\d*|\d+(?:\.\d+)*\.?)\s+[A-Z]|^(?:Abstract|Introduction|Related Work|Background|Method|Methods|Methodology|Experiments?|Results?|Discussion|Conclusion|Conclusions|Limitations?|Acknowledgments?|Acknowledgements?|References|Appendix)\b/i;

const CAPTION_RE = /^(?:Figure|Fig\.|Table|Algorithm|Listing)\s*\d+/i;

const PURE_MARGIN_NUMBER_RE = /^[-–—\s]*\d{1,4}[-–—\s]*$/;

/**
 * Pure, column-aware layout grouper turning normalized PDF text spans into
 * paragraph/heading/caption blocks ready for in-place translation.
 */
export function buildPdfTextBlocks(rawItems: RawPdfTextItem[]): PdfTextBlock[] {
  const filtered = rawItems.filter((item) => {
    const trimmed = item.text.trim();
    if (!trimmed) return false;
    // Skip running page numbers at very top/bottom page margins.
    if (
      (item.top < 0.045 || item.bottom > 0.955) &&
      PURE_MARGIN_NUMBER_RE.test(trimmed)
    ) {
      return false;
    }
    return true;
  });

  if (filtered.length === 0) return [];

  const lines = groupItemsIntoLines(filtered);
  if (lines.length === 0) return [];

  const orderedLines = sortLinesReadingOrder(lines);
  const medianFont = computeMedianFont(orderedLines);
  const merged = mergeLinesIntoParagraphs(orderedLines, medianFont);

  const blocks: PdfTextBlock[] = [];
  for (const candidate of merged) {
    const cleanedText = cleanJoinedText(candidate.text);
    const kind = classifyBlock(
      cleanedText,
      candidate.fontHeight,
      candidate.lineCount,
      medianFont,
    );
    if (!isTranslatableBlock(cleanedText, kind)) continue;

    blocks.push({
      id: blocks.length + 1,
      x: clamp01(candidate.left),
      y: clamp01(candidate.top),
      width: clamp01(Math.max(0.02, candidate.right - candidate.left)),
      height: clamp01(Math.max(0.01, candidate.bottom - candidate.top)),
      fontRatio: candidate.fontHeight,
      lineCount: candidate.lineCount,
      text: cleanedText,
      kind,
    });
  }

  return blocks;
}

function groupItemsIntoLines(items: RawPdfTextItem[]): VisualLine[] {
  const sorted = [...items].sort((a, b) => {
    const midA = (a.top + a.bottom) / 2;
    const midB = (b.top + b.bottom) / 2;
    const band = Math.max(a.fontHeight, b.fontHeight) * 0.45;
    if (Math.abs(midA - midB) > band) return midA - midB;
    return a.left - b.left;
  });

  const lines: VisualLine[] = [];

  for (const item of sorted) {
    const itemMid = (item.top + item.bottom) / 2;
    let bestLine: VisualLine | null = null;
    let bestGap = Number.POSITIVE_INFINITY;

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line) continue;
      const lineMid = (line.top + line.bottom) / 2;
      const maxFont = Math.max(line.fontHeight, item.fontHeight);
      if (itemMid - lineMid > maxFont * 2.5) break;
      if (Math.abs(itemMid - lineMid) > maxFont * 0.55) continue;

      const gap = item.left - line.right;
      const maxHorizontalGap = Math.max(0.028, maxFont * 2.6);
      if (gap < -maxFont * 1.2 || gap > maxHorizontalGap) continue;

      if (gap < bestGap) {
        bestGap = gap;
        bestLine = line;
      }
    }

    if (bestLine) {
      const needsSpace =
        bestGap > Math.max(bestLine.fontHeight, item.fontHeight) * 0.14 &&
        !bestLine.text.endsWith(' ') &&
        !item.text.startsWith(' ');
      bestLine.text = `${bestLine.text}${needsSpace ? ' ' : ''}${item.text}`;
      bestLine.left = Math.min(bestLine.left, item.left);
      bestLine.top = Math.min(bestLine.top, item.top);
      bestLine.right = Math.max(bestLine.right, item.right);
      bestLine.bottom = Math.max(bestLine.bottom, item.bottom);
      bestLine.fontHeight = (bestLine.fontHeight + item.fontHeight) / 2;
    } else {
      lines.push({
        left: item.left,
        top: item.top,
        right: item.right,
        bottom: item.bottom,
        fontHeight: item.fontHeight,
        text: item.text,
      });
    }
  }

  return lines
    .map((line) => ({
      ...line,
      text: line.text.replace(/\s+/g, ' ').trim(),
    }))
    .filter((line) => line.text.length > 0);
}

/**
 * Sort lines in natural reading order, respecting two-column academic paper
 * layouts where full-width titles/abstracts/figures divide left and right
 * column bands.
 */
function sortLinesReadingOrder(lines: VisualLine[]): VisualLine[] {
  const leftOnly = lines.filter((line) => line.right <= 0.525);
  const rightOnly = lines.filter((line) => line.left >= 0.475);
  const isTwoColumn =
    leftOnly.length >= 4 &&
    rightOnly.length >= 4 &&
    leftOnly.length + rightOnly.length >= lines.length * 0.45;

  if (!isTwoColumn) {
    return [...lines].sort((a, b) => a.top - b.top || a.left - b.left);
  }

  const byTop = [...lines].sort((a, b) => a.top - b.top || a.left - b.left);
  const result: VisualLine[] = [];
  let leftBand: VisualLine[] = [];
  let rightBand: VisualLine[] = [];

  const flushBand = () => {
    if (leftBand.length > 0) {
      leftBand.sort((a, b) => a.top - b.top || a.left - b.left);
      result.push(...leftBand);
      leftBand = [];
    }
    if (rightBand.length > 0) {
      rightBand.sort((a, b) => a.top - b.top || a.left - b.left);
      result.push(...rightBand);
      rightBand = [];
    }
  };

  for (const line of byTop) {
    if (line.right <= 0.525) {
      leftBand.push(line);
    } else if (line.left >= 0.475) {
      rightBand.push(line);
    } else {
      flushBand();
      result.push(line);
    }
  }
  flushBand();
  return result;
}

interface ParagraphDraft {
  left: number;
  top: number;
  right: number;
  bottom: number;
  fontHeight: number;
  lineCount: number;
  lastLineLeft: number;
  lastLineBottom: number;
  text: string;
}

function mergeLinesIntoParagraphs(
  lines: VisualLine[],
  medianFont: number,
): ParagraphDraft[] {
  const drafts: ParagraphDraft[] = [];

  for (const line of lines) {
    const prev = drafts[drafts.length - 1];
    if (prev && shouldMergeLine(prev, line, medianFont)) {
      prev.text = joinLinesText(prev.text, line.text);
      prev.left = Math.min(prev.left, line.left);
      prev.right = Math.max(prev.right, line.right);
      prev.bottom = Math.max(prev.bottom, line.bottom);
      prev.fontHeight =
        (prev.fontHeight * prev.lineCount + line.fontHeight) /
        (prev.lineCount + 1);
      prev.lineCount += 1;
      prev.lastLineLeft = line.left;
      prev.lastLineBottom = line.bottom;
    } else {
      drafts.push({
        left: line.left,
        top: line.top,
        right: line.right,
        bottom: line.bottom,
        fontHeight: line.fontHeight,
        lineCount: 1,
        lastLineLeft: line.left,
        lastLineBottom: line.bottom,
        text: line.text,
      });
    }
  }

  return drafts;
}

function shouldMergeLine(
  prev: ParagraphDraft,
  line: VisualLine,
  medianFont: number,
): boolean {
  const maxFont = Math.max(prev.fontHeight, line.fontHeight);
  const fontRatio = line.fontHeight / Math.max(0.001, prev.fontHeight);
  if (fontRatio < 0.84 || fontRatio > 1.2) return false;

  const verticalGap = line.top - prev.lastLineBottom;
  if (verticalGap < -maxFont * 0.35 || verticalGap > maxFont * 0.85) {
    return false;
  }

  const overlapLeft = Math.max(prev.left, line.left);
  const overlapRight = Math.min(prev.right, line.right);
  if (overlapRight <= overlapLeft) return false;

  if (Math.abs(line.left - prev.left) > 0.065) return false;

  if (HEADING_RE.test(line.text) || CAPTION_RE.test(line.text)) return false;

  if (
    prev.lineCount === 1 &&
    HEADING_RE.test(prev.text) &&
    (prev.fontHeight >= medianFont * 1.05 || prev.right - prev.left < 0.34)
  ) {
    return false;
  }

  if (
    line.left - prev.left > 0.012 &&
    /[.?!:"]$/.test(prev.text.trim()) &&
    prev.lineCount >= 2
  ) {
    return false;
  }

  if (/^(?:[•◦▪▫–—-]\s+|\(\d+\)\s+|\[\d+\]\s+)/.test(line.text)) {
    return false;
  }

  return true;
}

function joinLinesText(prev: string, next: string): string {
  const left = prev.trimEnd();
  const right = next.trimStart();
  if (/[A-Za-z]-$/.test(left) && /^[a-z]/.test(right)) {
    return `${left.slice(0, -1)}${right}`;
  }
  return `${left} ${right}`;
}

function cleanJoinedText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function classifyBlock(
  text: string,
  fontHeight: number,
  lineCount: number,
  medianFont: number,
): PdfBlockKind {
  if (CAPTION_RE.test(text)) return 'caption';
  if (
    lineCount <= 3 &&
    (fontHeight >= medianFont * 1.15 || HEADING_RE.test(text))
  ) {
    return 'heading';
  }
  return 'paragraph';
}

function isTranslatableBlock(text: string, kind: PdfBlockKind): boolean {
  if (text.length < 4) return false;

  const words = text.match(/[A-Za-z]{2,}/g) ?? [];
  if (kind === 'heading' || kind === 'caption') {
    if (words.length < 1) return false;
  } else if (words.length < 3 || text.length < 18) {
    return false;
  }

  const letterCount = (text.match(/[A-Za-z]/g) ?? []).length;
  const nonSpaceCount = text.replace(/\s+/g, '').length;
  if (nonSpaceCount === 0) return false;
  const letterRatio = letterCount / nonSpaceCount;

  if (kind === 'heading' || kind === 'caption') {
    return letterRatio >= 0.45;
  }
  return letterRatio >= 0.55;
}

function computeMedianFont(lines: VisualLine[]): number {
  const heights = lines.map((line) => line.fontHeight).sort((a, b) => a - b);
  const mid = Math.floor(heights.length / 2);
  return heights[mid] ?? 0.012;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
