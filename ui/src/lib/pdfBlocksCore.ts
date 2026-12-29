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
export type PdfBlockAlign = 'left' | 'center';
export type PdfFontStyle = 'serif' | 'sans' | 'mono';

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
  /** True when the source font appears italic/oblique (e.g., subsection headings). */
  isItalic: boolean;
  /** Dominant font family style inferred from the source PDF font metadata. */
  fontStyle: PdfFontStyle;
  /** Preserved horizontal alignment within the source column. */
  align: PdfBlockAlign;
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
  italicChars: number;
  sansChars: number;
  monoChars: number;
  /** Number of disjoint sibling visual lines sharing this same baseline band. */
  baselinePeers: number;
}

const HEADING_RE =
  /^(?:[IVX]+\.\s+[A-Z]|[A-Z]\.\d*\.?\s+[A-Z]|\d+(?:\.\d+)*\.?\s+[A-Z]|(?:Abstract|Introduction|Related Work|Background|Method|Methods|Methodology|Experiments?|Results?|Discussion|Conclusion|Conclusions|Limitations?|Acknowledgments?|Acknowledgements?|References|Appendix)\b)/i;

const CAPTION_RE = /^(?:Figure|Fig\.|Table|Algorithm|Listing)\s*(?:[IVX]+|\d+)/i;

const PURE_MARGIN_NUMBER_RE = /^[-–—\s]*\d{1,4}[-–—\s]*$/;

const MATH_FONT_RE =
  /(?:cmmi|cmsy|cmex|msam|msbm|eufm|eusm|mtmi|mtsy|txmi|pxmi|rtxmi|stix|symbol|math)/i;

const BOLD_FONT_RE = /(?:bold|cmbx|bx\d|demi|semibold|heavy|-bd\b)/i;

const ITALIC_FONT_RE = /(?:italic|oblique|cmti|cmsl|ti\d|-it\b|slant)/i;

const MONO_FONT_RE = /(?:mono|courier|cmtt|consolas|menlo|inconsolata|code)/i;

const SANS_FONT_RE =
  /(?:sans|helvetica|arial|cmss|sfss|inter|roboto|calibri|gothic|myriad|futura|avenir|open\s*sans)/i;

const MATH_SYMBOL_RE = /[∑∏∫∂∇∈∉∋∀∃≤≥≠≈≡∝×÷±∓∞√→←↔⇒⇔α-ωΑ-Ω⟨⟩‖]/g;

/**
 * Pure, column-aware layout grouper turning normalized PDF text spans into
 * paragraph/heading/caption blocks with exact line-level erasure rectangles,
 * table/equation isolation, and collision-clamped maximum heights.
 */
export function buildPdfTextBlocks(rawItems: RawPdfTextItem[]): PdfTextBlock[] {
  const filtered = rawItems.filter((item) => {
    const trimmed = item.text.trim();
    if (!trimmed) return false;
    if (
      (item.top < 0.042 || item.bottom > 0.958) &&
      PURE_MARGIN_NUMBER_RE.test(trimmed)
    ) {
      return false;
    }
    return true;
  });

  if (filtered.length === 0) return [];

  // Detect a vertical two-column gutter BEFORE line grouping so narrow IEEE/CVPR
  // center gutters (~16pt / 0.025 page width) can NEVER be bridged into one line.
  const gutterX = detectColumnGutter(filtered);

  const lines = groupItemsIntoLines(filtered, gutterX);
  if (lines.length === 0) return [];

  annotateBaselinePeers(lines, gutterX);

  const orderedLines = sortLinesReadingOrder(lines, gutterX);
  const medianFont = computeMedianFont(orderedLines);
  const columnBounds = computeColumnBounds(orderedLines, gutterX);
  const tableZones = detectTableZones(orderedLines, gutterX);

  const proseLines: VisualLine[] = [];
  const obstacles: NormalizedRect[] = [...tableZones];

  for (const line of orderedLines) {
    if (
      isInsideAnyZone(line, tableZones) ||
      isEquationOrTableLine(line, gutterX, columnBounds)
    ) {
      obstacles.push(lineToRect(line));
    } else {
      proseLines.push(line);
    }
  }

  const merged = mergeLinesIntoParagraphs(proseLines, medianFont, gutterX);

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

    // Find the nearest obstacle or block below this block in the same horizontal span.
    let nearestBelow = 0.968;
    for (const box of allBoxes) {
      // Skip self (same origin) and boxes above us.
      if (Math.abs(box.y - y) < 0.0015 && Math.abs(box.x - x) < 0.0015) {
        continue;
      }
      if (box.y <= y + 0.002) continue;
      const horizOverlap =
        Math.min(x + width, box.x + box.width) - Math.max(x, box.x);
      if (horizOverlap <= 0.015) continue;
      if (box.y < nearestBelow) {
        nearestBelow = box.y;
      }
    }

    // Clamp strictly above `nearestBelow` so blocks NEVER overlap each other.
    const safeLimit = Math.max(draft.fontHeight * 1.15, nearestBelow - y - 0.0035);
    const maxHeight = clamp01(
      Math.min(
        safeLimit,
        Math.max(height, Math.min(safeLimit, height + draft.fontHeight * 0.9)),
      ),
    );

    const col = columnOf(draft.left, draft.right, gutterX);
    const bounds = columnBounds[col];
    const colWidth = bounds ? bounds.right - bounds.left : 0;
    const colCenter = bounds ? (bounds.left + bounds.right) / 2 : 0.5;
    const blockCenter = x + width / 2;
    const isCentered =
      bounds !== undefined &&
      colWidth > 0.2 &&
      (kind === 'heading' || kind === 'caption') &&
      draft.lineCount <= 3 &&
      width < colWidth * 0.88 &&
      Math.abs(blockCenter - colCenter) <= 0.025 &&
      x - bounds.left >= 0.02;

    // Expand centered heading/caption container symmetrically inside its column
    // so translated Chinese stays dead-center without clipping on either side.
    const finalX = isCentered ? bounds.left : x;
    const finalWidth = isCentered ? colWidth : width;

    return {
      id: index + 1,
      x: finalX,
      y,
      width: finalWidth,
      height: Math.min(height, maxHeight),
      maxHeight,
      lineRects: draft.lineRects,
      fontRatio: draft.fontHeight,
      lineCount: draft.lineCount,
      isBold: draft.isBold,
      isItalic: draft.isItalic,
      fontStyle: draft.fontStyle,
      align: isCentered ? 'center' : 'left',
      text,
      kind,
    };
  });

  return blocks;
}

/**
 * Detect the x-coordinate of a center two-column gutter (typically 0.47–0.53)
 * by measuring how many text spans exist strictly to the left vs right of each
 * candidate split while crossing spans remain rare.
 */
function detectColumnGutter(items: RawPdfTextItem[]): number | null {
  if (items.length < 8) return null;

  let bestX: number | null = null;
  let bestScore = -1;

  for (let step = 44; step <= 56; step += 1) {
    const x = step / 100;
    let leftCount = 0;
    let rightCount = 0;
    let crossingCount = 0;

    for (const item of items) {
      if (item.right <= x + 0.003) {
        leftCount += 1;
      } else if (item.left >= x - 0.003) {
        rightCount += 1;
      } else {
        crossingCount += 1;
      }
    }

    const total = leftCount + rightCount + crossingCount;
    if (total === 0) continue;
    const minSide = Math.min(leftCount, rightCount);
    const crossingRatio = crossingCount / total;

    // A genuine two-column page has substantial content on both sides and very
    // few raw spans crossing the center gutter (titles/abstracts only).
    if (minSide >= Math.max(4, total * 0.18) && crossingRatio <= 0.16) {
      const score = minSide - crossingCount * 4;
      if (score > bestScore) {
        bestScore = score;
        bestX = x;
      }
    }
  }

  return bestX;
}

function columnOf(left: number, right: number, gutterX: number | null): 'left' | 'right' | 'full' {
  if (gutterX === null) return 'full';
  if (right <= gutterX + 0.006) return 'left';
  if (left >= gutterX - 0.006) return 'right';
  return 'full';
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

function isItalicItem(item: RawPdfTextItem): boolean {
  if (item.fontName && ITALIC_FONT_RE.test(item.fontName)) return true;
  if (item.fontFamily && ITALIC_FONT_RE.test(item.fontFamily)) return true;
  return false;
}

function isMonoItem(item: RawPdfTextItem): boolean {
  if (item.fontFamily && MONO_FONT_RE.test(item.fontFamily)) return true;
  if (item.fontName && MONO_FONT_RE.test(item.fontName)) return true;
  return false;
}

function isSansItem(item: RawPdfTextItem): boolean {
  if (item.fontFamily && SANS_FONT_RE.test(item.fontFamily)) return true;
  if (item.fontName && SANS_FONT_RE.test(item.fontName)) return true;
  return false;
}

function resolveFontStyle(
  totalChars: number,
  monoChars: number,
  sansChars: number,
): PdfFontStyle {
  if (totalChars <= 0) return 'serif';
  if (monoChars / totalChars >= 0.5) return 'mono';
  if (sansChars / totalChars >= 0.5) return 'sans';
  return 'serif';
}

function groupItemsIntoLines(
  items: RawPdfTextItem[],
  gutterX: number | null,
): VisualLine[] {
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
    const itemCol = columnOf(item.left, item.right, gutterX);
    const nonSpaceLen = item.text.replace(/\s+/g, '').length;
    const mathCount = isMathItem(item)
      ? nonSpaceLen
      : (item.text.match(MATH_SYMBOL_RE) ?? []).length;
    const boldCount = isBoldItem(item) ? nonSpaceLen : 0;
    const italicCount = isItalicItem(item) ? nonSpaceLen : 0;
    const monoCount = isMonoItem(item) ? nonSpaceLen : 0;
    const sansCount = !monoCount && isSansItem(item) ? nonSpaceLen : 0;

    let bestLine: VisualLine | null = null;
    let bestGap = Number.POSITIVE_INFINITY;
    let isScriptAttachment = false;

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line) continue;

      // Never bridge a detected two-column center gutter when grouping lines.
      if (gutterX !== null) {
        const lineCol = columnOf(line.left, line.right, gutterX);
        if (
          (lineCol === 'left' && itemCol === 'right') ||
          (lineCol === 'right' && itemCol === 'left')
        ) {
          continue;
        }
      }

      const lineMid = (line.top + line.bottom) / 2;
      const maxFont = Math.max(line.fontHeight, item.fontHeight);
      if (itemMid - lineMid > maxFont * 2.5) break;

      const isSubOrSuper =
        item.fontHeight < line.fontHeight * 0.85 &&
        item.bottom >= line.top - line.fontHeight * 0.35 &&
        item.top <= line.bottom + line.fontHeight * 0.35;

      if (!isSubOrSuper && Math.abs(itemMid - lineMid) > maxFont * 0.5) {
        continue;
      }

      const gap = item.left - line.right;
      // Keep horizontal gap tight enough (~8–10pt on Letter) to merge normal and
      // justified word spaces while NEVER crossing IEEE column gutters or table columns.
      const maxHorizontalGap = isSubOrSuper
        ? Math.min(0.012, maxFont * 1.0)
        : Math.min(0.015, maxFont * 1.25);

      if (gap < -maxFont * 1.1 || gap > maxHorizontalGap) continue;

      if (gap < bestGap) {
        bestGap = gap;
        bestLine = line;
        isScriptAttachment = isSubOrSuper;
      }
    }

    if (bestLine) {
      const needsSpace =
        !isScriptAttachment &&
        bestGap > Math.max(bestLine.fontHeight, item.fontHeight) * 0.14 &&
        !bestLine.text.endsWith(' ') &&
        !item.text.startsWith(' ');
      bestLine.text = `${bestLine.text}${needsSpace ? ' ' : ''}${item.text}`;
      bestLine.left = Math.min(bestLine.left, item.left);
      bestLine.right = Math.max(bestLine.right, item.right);
      if (!isScriptAttachment) {
        bestLine.top = Math.min(bestLine.top, item.top);
        bestLine.bottom = Math.max(bestLine.bottom, item.bottom);
        bestLine.fontHeight = (bestLine.fontHeight + item.fontHeight) / 2;
      } else {
        bestLine.top = Math.min(bestLine.top, item.top);
        bestLine.bottom = Math.max(bestLine.bottom, item.bottom);
      }
      bestLine.mathChars += mathCount;
      bestLine.totalChars += nonSpaceLen;
      bestLine.boldChars += boldCount;
      bestLine.italicChars += italicCount;
      bestLine.sansChars += sansCount;
      bestLine.monoChars += monoCount;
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
        italicChars: italicCount,
        sansChars: sansCount,
        monoChars: monoCount,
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
 * Count disjoint sibling spans sharing each line's baseline WITHIN THE SAME
 * COLUMN (so left-column and right-column prose lines don't count each other as
 * table peers, whereas a 3+ column table inside one half-page cleanly gets
 * `baselinePeers >= 3`).
 */
function annotateBaselinePeers(
  lines: VisualLine[],
  gutterX: number | null,
): void {
  for (let i = 0; i < lines.length; i += 1) {
    const a = lines[i];
    if (!a) continue;
    const colA = columnOf(a.left, a.right, gutterX);
    const midA = (a.top + a.bottom) / 2;
    let peers = 1;
    for (let j = 0; j < lines.length; j += 1) {
      if (i === j) continue;
      const b = lines[j];
      if (!b) continue;
      const colB = columnOf(b.left, b.right, gutterX);
      if (colA !== 'full' && colB !== 'full' && colA !== colB) continue;
      const midB = (b.top + b.bottom) / 2;
      const band = Math.max(a.fontHeight, b.fontHeight) * 0.6;
      if (Math.abs(midA - midB) <= band) {
        peers += 1;
      }
    }
    a.baselinePeers = peers;
  }
}

/**
 * Detect rectangular table zones (3+ vertically nearby rows with 3+ disjoint
 * column cells inside the same half-page or full-width span) so every cell in
 * the table — including 2-word row labels like "hip pitch" — stays untouched.
 */
function detectTableZones(
  lines: VisualLine[],
  gutterX: number | null,
): NormalizedRect[] {
  const tableLines = lines.filter(
    (line) => line.baselinePeers >= 3 && !CAPTION_RE.test(line.text),
  );
  if (tableLines.length < 6) return [];

  const buckets = new Map<string, VisualLine[]>();
  for (const line of tableLines) {
    const col = columnOf(line.left, line.right, gutterX);
    const list = buckets.get(col) ?? [];
    list.push(line);
    buckets.set(col, list);
  }

  const zones: NormalizedRect[] = [];
  for (const group of buckets.values()) {
    group.sort((a, b) => a.top - b.top);
    let cluster: VisualLine[] = [];

    const flushCluster = () => {
      // Count distinct vertical rows in this cluster.
      const rowBands: number[] = [];
      for (const item of cluster) {
        const mid = (item.top + item.bottom) / 2;
        if (
          rowBands.length === 0 ||
          Math.abs(mid - (rowBands[rowBands.length - 1] ?? 0)) > 0.008
        ) {
          rowBands.push(mid);
        }
      }
      if (rowBands.length >= 3) {
        const left = Math.min(...cluster.map((l) => l.left));
        const top = Math.min(...cluster.map((l) => l.top));
        const right = Math.max(...cluster.map((l) => l.right));
        const bottom = Math.max(...cluster.map((l) => l.bottom));
        zones.push({
          x: clamp01(left - 0.004),
          y: clamp01(top - 0.004),
          width: clamp01(right - left + 0.008),
          height: clamp01(bottom - top + 0.008),
        });
      }
      cluster = [];
    };

    for (const line of group) {
      const last = cluster[cluster.length - 1];
      if (!last || line.top - last.bottom <= 0.035) {
        cluster.push(line);
      } else {
        flushCluster();
        cluster.push(line);
      }
    }
    flushCluster();
  }

  return zones;
}

function isInsideAnyZone(line: VisualLine, zones: NormalizedRect[]): boolean {
  const midX = (line.left + line.right) / 2;
  const midY = (line.top + line.bottom) / 2;
  return zones.some(
    (z) =>
      midX >= z.x &&
      midX <= z.x + z.width &&
      midY >= z.y &&
      midY <= z.y + z.height,
  );
}

interface ColumnSpan {
  left: number;
  right: number;
}

type ColumnBounds = Partial<Record<'left' | 'right' | 'full', ColumnSpan>>;

function computeColumnBounds(
  lines: VisualLine[],
  gutterX: number | null,
): ColumnBounds {
  const byCol: Record<'left' | 'right' | 'full', VisualLine[]> = {
    left: [],
    right: [],
    full: [],
  };
  for (const line of lines) {
    byCol[columnOf(line.left, line.right, gutterX)].push(line);
  }
  const result: ColumnBounds = {};
  for (const key of ['left', 'right', 'full'] as const) {
    const group = byCol[key];
    if (group.length === 0) continue;
    const lefts = group.map((l) => l.left).sort((a, b) => a - b);
    const rights = group.map((l) => l.right).sort((a, b) => a - b);
    // Use 15th/85th percentile to ignore outliers while capturing true column margins.
    const left = lefts[Math.floor(lefts.length * 0.15)] ?? lefts[0] ?? 0;
    const right =
      rights[Math.min(rights.length - 1, Math.floor(rights.length * 0.85))] ??
      rights[rights.length - 1] ??
      1;
    if (right > left) {
      result[key] = { left, right };
    }
  }
  return result;
}

function isEquationOrTableLine(
  line: VisualLine,
  gutterX: number | null,
  columnBounds: ColumnBounds,
): boolean {
  if (line.totalChars === 0) return true;
  if (CAPTION_RE.test(line.text)) return false;

  const col = columnOf(line.left, line.right, gutterX);
  const colSpan = columnBounds[col];
  const startsAtColumnMargin =
    colSpan !== undefined && Math.abs(line.left - colSpan.left) <= 0.028;

  // Keep prose lines that merely contain inline math (e.g. "with λa = 0.1" or
  // table footnotes like "|q̇| (3), P_99 that of |τ q̇|. s^b_j is activity...").
  // Standalone displayed equations are either indented/centered OR have almost
  // no regular alphabetic prose words.
  const alphaWords = line.text.match(/[A-Za-z]{3,}/g) ?? [];
  const mathRatio = line.mathChars / line.totalChars;
  if (mathRatio >= 0.58) {
    if (startsAtColumnMargin && alphaWords.length >= 2) {
      return false;
    }
    if (alphaWords.length <= 2) {
      return true;
    }
  }
  if (line.mathChars >= 4 && alphaWords.length === 0) {
    return true;
  }

  // 3+ disjoint cells on the same baseline within the same column => table row.
  const width = line.right - line.left;
  if (line.baselinePeers >= 3 && width < 0.34) {
    return true;
  }

  return false;
}

function sortLinesReadingOrder(
  lines: VisualLine[],
  gutterX: number | null,
): VisualLine[] {
  if (gutterX === null) {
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
    const col = columnOf(line.left, line.right, gutterX);
    if (col === 'left') {
      leftBand.push(line);
    } else if (col === 'right') {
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
  italicChars: number;
  sansChars: number;
  monoChars: number;
  totalChars: number;
  isBold: boolean;
  isItalic: boolean;
  fontStyle: PdfFontStyle;
  text: string;
}

function mergeLinesIntoParagraphs(
  lines: VisualLine[],
  medianFont: number,
  gutterX: number | null,
): ParagraphDraft[] {
  const drafts: ParagraphDraft[] = [];

  for (const line of lines) {
    const prev = drafts[drafts.length - 1];
    if (prev && shouldMergeLine(prev, line, medianFont, gutterX)) {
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
      prev.italicChars += line.italicChars;
      prev.sansChars += line.sansChars;
      prev.monoChars += line.monoChars;
      prev.totalChars += line.totalChars;
      prev.isBold =
        prev.totalChars > 0 && prev.boldChars / prev.totalChars >= 0.6;
      prev.isItalic =
        prev.totalChars > 0 && prev.italicChars / prev.totalChars >= 0.6;
      prev.fontStyle = resolveFontStyle(
        prev.totalChars,
        prev.monoChars,
        prev.sansChars,
      );
    } else {
      const isBold =
        line.totalChars > 0 && line.boldChars / line.totalChars >= 0.6;
      const isItalic =
        line.totalChars > 0 && line.italicChars / line.totalChars >= 0.6;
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
        italicChars: line.italicChars,
        sansChars: line.sansChars,
        monoChars: line.monoChars,
        totalChars: line.totalChars,
        isBold,
        isItalic,
        fontStyle: resolveFontStyle(
          line.totalChars,
          line.monoChars,
          line.sansChars,
        ),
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
  gutterX: number | null,
): boolean {
  // Never merge across column boundaries.
  if (gutterX !== null) {
    const prevCol = columnOf(prev.left, prev.right, gutterX);
    const lineCol = columnOf(line.left, line.right, gutterX);
    if (prevCol !== lineCol) return false;
  }

  const maxFont = Math.max(prev.fontHeight, line.fontHeight);
  const fontRatio = line.fontHeight / Math.max(0.001, prev.fontHeight);
  if (fontRatio < 0.84 || fontRatio > 1.2) return false;

  const verticalGap = line.top - prev.lastLineBottom;
  if (verticalGap < -maxFont * 0.35 || verticalGap > maxFont * 0.8) {
    return false;
  }

  const overlapLeft = Math.max(prev.left, line.left);
  const overlapRight = Math.min(prev.right, line.right);
  if (overlapRight <= overlapLeft) return false;

  if (Math.abs(line.left - prev.left) > 0.06) return false;

  if (HEADING_RE.test(line.text) || CAPTION_RE.test(line.text)) return false;

  if (
    prev.lineCount === 1 &&
    (HEADING_RE.test(prev.text) || prev.isBold) &&
    (prev.fontHeight >= medianFont * 1.04 || prev.right - prev.left < 0.34)
  ) {
    return false;
  }

  // First-line indent starting a new paragraph (even after a short 1-line paragraph).
  if (
    line.left - prev.left > 0.01 &&
    /[.?!:"]$/.test(prev.text.trim())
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
