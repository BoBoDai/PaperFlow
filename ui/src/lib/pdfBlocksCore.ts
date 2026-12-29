/** Raw text box normalized to [0..1] page coordinates (origin at top-left). */
export interface RawPdfTextItem {
  left: number;
  top: number;
  right: number;
  bottom: number;
  fontHeight: number;
  text: string;
  /** PDF internal font name (e.g. "g_d0_f3" or "CMMI10") when available. */
  fontName?: string;
  /** PDF.js resolved CSS font family (e.g. "serif", "sans-serif", "monospace"). */
  fontFamily?: string;
}

export interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type PdfBlockKind = 'heading' | 'paragraph' | 'caption';

/** Layout-grouped translatable text block in normalized [0..1] page coordinates. */
export interface PdfTextBlock {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /**
   * Maximum safe normalized height before colliding with the next block,
   * formula, table row, or page margin in the same horizontal column.
   */
  maxHeight: number;
  /** Exact normalized bounding box of every original visual line in this block. */
  lineRects: NormalizedRect[];
  /** Median line font height as a fraction of total page height. */
  fontRatio: number;
  /** Number of visual lines merged into this block. */
  lineCount: number;
  /** True when the source font appears bold (e.g., section headings). */
  isBold: boolean;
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
  mathChars: number;
  totalChars: number;
  boldChars: number;
  /** Number of disjoint sibling visual lines sharing this same baseline band. */
  baselinePeers: number;
}

const HEADING_RE =
  /^(?:[A-Z]\.\d*|\d+(?:\.\d+)*\.?)\s+[A-Z]|^(?:Abstract|Introduction|Related Work|Background|Method|Methods|Methodology|Experiments?|Results?|Discussion|Conclusion|Conclusions|Limitations?|Acknowledgments?|Acknowledgements?|References|Appendix)\b/i;

const CAPTION_RE = /^(?:Figure|Fig\.|Table|Algorithm|Listing)\s*\d+/i;

const PURE_MARGIN_NUMBER_RE = /^[-–—\s]*\d{1,4}[-–—\s]*$/;

const MATH_FONT_RE =
  /(?:cmmi|cmsy|cmex|msam|msbm|eufm|eusm|mtmi|mtsy|txmi|pxmi|rtxmi|stix|symbol|math)/i;

const BOLD_FONT_RE = /(?:bold|cmbx|bx\d|demi|semibold|heavy|-bd\b)/i;

const MATH_SYMBOL_RE = /[∑∏∫∂∇∈∉∋∀∃≤≥≠≈≡∝×÷±∓∞√∝→←↔⇒⇔α-ωΑ-Ω⟨⟩‖]/g;

/**
 * Pure, column-aware layout grouper turning normalized PDF text spans into
 * paragraph/heading/caption blocks with exact line-level erasure rectangles
 * and collision-clamped maximum heights.
 */
export function buildPdfTextBlocks(rawItems: RawPdfTextItem[]): PdfTextBlock[] {
  const filtered = rawItems.filter((item) => {
    const trimmed = item.text.trim();
    if (!trimmed) return false;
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

  annotateBaselinePeers(lines);

  const orderedLines = sortLinesReadingOrder(lines);
  const medianFont = computeMedianFont(orderedLines);

  // Separate non-prose lines (math equations, multi-column table rows) early so
  // they never merge into adjacent paragraphs and still act as layout obstacles.
  const proseLines: VisualLine[] = [];
  const obstacles: NormalizedRect[] = [];

  for (const line of orderedLines) {
    if (isEquationOrTableLine(line)) {
      obstacles.push(lineToRect(line));
    } else {
      proseLines.push(line);
    }
  }

  const merged = mergeLinesIntoParagraphs(proseLines, medianFont);

  const candidates: Array<{
    draft: ParagraphDraft;
    text: string;
    kind: PdfBlockKind;
  }> = [];

  for (const draft of merged) {
    const cleanedText = cleanJoinedText(draft.text);
    const kind = classifyBlock(
      cleanedText,
      draft.fontHeight,
      draft.lineCount,
      draft.isBold,
      medianFont,
    );
    if (!isTranslatableBlock(cleanedText, kind)) {
      obstacles.push({
        x: clamp01(draft.left),
        y: clamp01(draft.top),
        width: clamp01(Math.max(0.01, draft.right - draft.left)),
        height: clamp01(Math.max(0.008, draft.bottom - draft.top)),
      });
      continue;
    }
    candidates.push({ draft, text: cleanedText, kind });
  }

  // Register every translatable block's bounding box as an obstacle for blocks above it.
  const allBoxes: NormalizedRect[] = [
    ...obstacles,
    ...candidates.map(({ draft }) => ({
      x: clamp01(draft.left),
      y: clamp01(draft.top),
      width: clamp01(Math.max(0.02, draft.right - draft.left)),
      height: clamp01(Math.max(0.01, draft.bottom - draft.top)),
    })),
  ];

  const blocks: PdfTextBlock[] = candidates.map(({ draft, text, kind }, index) => {
    const x = clamp01(draft.left);
    const y = clamp01(draft.top);
    const width = clamp01(Math.max(0.02, draft.right - draft.left));
    const height = clamp01(Math.max(0.01, draft.bottom - draft.top));
    const bottom = y + height;

    // Find the nearest obstacle below this block that horizontally overlaps its column.
    let nearestBelow = 0.965;
    for (const box of allBoxes) {
      if (box.y <= y + 0.002) continue;
      const horizOverlap =
        Math.min(x + width, box.x + box.width) - Math.max(x, box.x);
      if (horizOverlap <= 0.01) continue;
      if (box.y >= bottom - 0.004 && box.y < nearestBelow) {
        nearestBelow = box.y;
      }
    }

    // Leave a tiny breathing gap (0.003 ≈ 2-3px) above the next block/equation.
    const maxBottom = Math.max(bottom, nearestBelow - 0.003);
    const maxHeight = clamp01(
      Math.min(maxBottom - y, height + Math.max(0.018, draft.fontHeight * 1.4)),
    );

    return {
      id: index + 1,
      x,
      y,
      width,
      height,
      maxHeight,
      lineRects: draft.lineRects,
      fontRatio: draft.fontHeight,
      lineCount: draft.lineCount,
      isBold: draft.isBold,
      text,
      kind,
    };
  });

  return blocks;
}

function lineToRect(line: VisualLine): NormalizedRect {
  return {
    x: clamp01(line.left),
    y: clamp01(line.top),
    width: clamp01(Math.max(0.01, line.right - line.left)),
    height: clamp01(Math.max(0.008, line.bottom - line.top)),
  };
}

function isMathItem(item: RawPdfTextItem): boolean {
  if (item.fontName && MATH_FONT_RE.test(item.fontName)) return true;
  if (item.fontFamily && MATH_FONT_RE.test(item.fontFamily)) return true;
  return false;
}

function isBoldItem(item: RawPdfTextItem): boolean {
  if (item.fontName && BOLD_FONT_RE.test(item.fontName)) return true;
  if (item.fontFamily && BOLD_FONT_RE.test(item.fontFamily)) return true;
  return false;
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
    const nonSpaceLen = item.text.replace(/\s+/g, '').length;
    const mathCount = isMathItem(item)
      ? nonSpaceLen
      : (item.text.match(MATH_SYMBOL_RE) ?? []).length;
    const boldCount = isBoldItem(item) ? nonSpaceLen : 0;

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
      const maxHorizontalGap = Math.max(0.026, maxFont * 2.5);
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
      bestLine.mathChars += mathCount;
      bestLine.totalChars += nonSpaceLen;
      bestLine.boldChars += boldCount;
    } else {
      lines.push({
        left: item.left,
        top: item.top,
        right: item.right,
        bottom: item.bottom,
        fontHeight: item.fontHeight,
        text: item.text,
        mathChars: mathCount,
        totalChars: nonSpaceLen,
        boldChars: boldCount,
        baselinePeers: 1,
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
 * Count how many disjoint horizontal spans share each line's vertical band.
 * A two-column page normally has at most 2 peers on one baseline; 3+ disjoint
 * short spans on the same baseline strongly indicate a table row or figure diagram.
 */
function annotateBaselinePeers(lines: VisualLine[]): void {
  for (let i = 0; i < lines.length; i += 1) {
    const a = lines[i];
    if (!a) continue;
    const midA = (a.top + a.bottom) / 2;
    let peers = 1;
    for (let j = 0; j < lines.length; j += 1) {
      if (i === j) continue;
      const b = lines[j];
      if (!b) continue;
      const midB = (b.top + b.bottom) / 2;
      const band = Math.max(a.fontHeight, b.fontHeight) * 0.6;
      if (Math.abs(midA - midB) <= band) {
        peers += 1;
      }
    }
    a.baselinePeers = peers;
  }
}

function isEquationOrTableLine(line: VisualLine): boolean {
  if (line.totalChars === 0) return true;
  // Dense math font / math symbols indicate an isolated formula line.
  if (line.mathChars / line.totalChars >= 0.42 && line.text.length < 140) {
    return true;
  }
  // 3+ disjoint short spans on the same baseline are almost always table cells
  // or diagram annotations rather than body paragraphs.
  const width = line.right - line.left;
  if (line.baselinePeers >= 3 && width < 0.32 && !CAPTION_RE.test(line.text)) {
    return true;
  }
  return false;
}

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
  lineRects: NormalizedRect[];
  boldChars: number;
  totalChars: number;
  isBold: boolean;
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
      prev.lineRects.push(lineToRect(line));
      prev.boldChars += line.boldChars;
      prev.totalChars += line.totalChars;
      prev.isBold = prev.totalChars > 0 && prev.boldChars / prev.totalChars >= 0.6;
    } else {
      const isBold =
        line.totalChars > 0 && line.boldChars / line.totalChars >= 0.6;
      drafts.push({
        left: line.left,
        top: line.top,
        right: line.right,
        bottom: line.bottom,
        fontHeight: line.fontHeight,
        lineCount: 1,
        lastLineLeft: line.left,
        lastLineBottom: line.bottom,
        lineRects: [lineToRect(line)],
        boldChars: line.boldChars,
        totalChars: line.totalChars,
        isBold,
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
    (HEADING_RE.test(prev.text) || prev.isBold) &&
    (prev.fontHeight >= medianFont * 1.04 || prev.right - prev.left < 0.34)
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
  isBold: boolean,
  medianFont: number,
): PdfBlockKind {
  if (CAPTION_RE.test(text)) return 'caption';
  if (
    lineCount <= 3 &&
    (fontHeight >= medianFont * 1.15 || HEADING_RE.test(text) || isBold)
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
