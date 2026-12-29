import type {
  NormalizedRect,
  PdfBlockKind,
  PdfFontStyle,
} from './pdfBlocksCore.ts';

/** Academic CJK + Latin serif stack matching LaTeX body typography. */
export const BODY_SERIF_FONT =
  "'Songti SC', 'Noto Serif SC', 'Source Han Serif SC', 'STSong', Georgia, serif";

/** Clean sans-serif stack for sans-serif documents, headings, and captions. */
export const HEADING_SANS_FONT =
  "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', 'Hiragino Sans GB', sans-serif";

/** Monospace stack for code or algorithm text blocks. */
export const MONO_CODE_FONT =
  "ui-monospace, SFMono-Regular, Menlo, Consolas, 'PingFang SC', monospace";

export interface FittedTypography {
  fontSize: number;
  minFontSize: number;
  lineHeight: number;
  minLineHeight: number;
  fontFamily: string;
  clipped: boolean;
}

export interface FitTypographyOptions {
  lineCount?: number;
  fontStyle?: PdfFontStyle;
}

export interface SampledBackground {
  /** CSS rgb(...) color matched to the underlying PDF page surface. */
  color: string;
  /** True when the pixels around the block look like a colorful/non-uniform figure. */
  isFigureSurface: boolean;
}

const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

let measureCtx: CanvasRenderingContext2D | null | undefined;

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (measureCtx !== undefined) return measureCtx;
  if (typeof document === 'undefined') {
    measureCtx = null;
    return null;
  }
  const canvas = document.createElement('canvas');
  measureCtx = canvas.getContext('2d');
  return measureCtx;
}

function pickFontFamily(
  kind: PdfBlockKind,
  fontStyle?: PdfFontStyle,
): string {
  if (fontStyle === 'mono') return MONO_CODE_FONT;
  if (fontStyle === 'sans') return HEADING_SANS_FONT;
  if (kind === 'paragraph') return BODY_SERIF_FONT;
  return HEADING_SANS_FONT;
}

/**
 * Measure the wrapped line count of `text` inside `maxWidthPx` using real
 * Canvas 2D glyph metrics when running in a browser, falling back to a
 * deterministic em-width estimator in headless Node tests.
 */
export function measureWrappedLines(
  text: string,
  fontSizePx: number,
  maxWidthPx: number,
  fontFamily: string,
  fontWeight: '400' | '600',
): number {
  const usableWidth = Math.max(16, maxWidthPx);
  const ctx = getMeasureContext();

  if (ctx) {
    ctx.font = `${fontWeight} ${fontSizePx}px ${fontFamily}`;
    const tokens = tokenizeForWrap(text);
    let lines = 1;
    let currentWidth = 0;

    for (const token of tokens) {
      if (token === '\n') {
        lines += 1;
        currentWidth = 0;
        continue;
      }
      const w = ctx.measureText(token).width;
      if (currentWidth > 0 && currentWidth + w > usableWidth) {
        lines += 1;
        currentWidth = token.trim().length === 0 ? 0 : w;
      } else {
        currentWidth += w;
      }
    }
    return lines;
  }

  // Deterministic fallback for Node unit tests without Canvas.
  let emUnits = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    emUnits += code > 0x2e80 ? 1.02 : 0.56;
  }
  const charsPerLine = Math.max(1, usableWidth / fontSizePx);
  return Math.max(1, Math.ceil(emUnits / charsPerLine));
}

function tokenizeForWrap(text: string): string[] {
  const tokens: string[] = [];
  let asciiBuf = '';

  const flushAscii = () => {
    if (asciiBuf) {
      tokens.push(asciiBuf);
      asciiBuf = '';
    }
  };

  for (const ch of text) {
    if (ch === '\n') {
      flushAscii();
      tokens.push('\n');
    } else if (ch.charCodeAt(0) > 0x2e80) {
      flushAscii();
      tokens.push(ch);
    } else if (ch === ' ') {
      asciiBuf += ch;
      flushAscii();
    } else {
      asciiBuf += ch;
    }
  }
  flushAscii();
  return tokens;
}

/**
 * Adaptively compute font family, font size, and line height so translated text:
 * - scales strictly proportionally across PDF zoom levels (no arbitrary 9.5/28px
 *   hard clamps that distort footnotes or zoomed-in titles),
 * - inherits the source block's visual line pitch and font family style,
 * - shrinks smoothly whenever translated text is denser than the box budget,
 * - breathes slightly larger and looser when a multi-line translated block is
 *   significantly shorter than the source paragraph footprint.
 */
export function fitBlockTypography(
  text: string,
  boxWidthPx: number,
  boxHeightPx: number,
  maxHeightPx: number,
  baseFontPx: number,
  kind: PdfBlockKind,
  isBold: boolean,
  options: FitTypographyOptions = {},
): FittedTypography {
  const fontFamily = pickFontFamily(kind, options.fontStyle);
  const fontWeight: '400' | '600' =
    kind === 'heading' || isBold ? '600' : '400';

  const safeBase = Math.max(6, baseFontPx);
  const lineCount = Math.max(1, options.lineCount ?? 1);
  const isCjk = CJK_RE.test(text);

  // Match the original block's line pitch (single-spaced IEEE vs double-spaced
  // draft submissions) instead of forcing one fixed line-height everywhere.
  const measuredPitch =
    lineCount > 1 ? boxHeightPx / (lineCount * safeBase) : 0;
  const idealLineHeight =
    kind === 'heading'
      ? 1.18
      : measuredPitch > 0
        ? clampFloat(measuredPitch, 1.16, 1.48)
        : 1.24;
  const tightLineHeight = kind === 'heading' ? 1.08 : 1.12;

  // Scale-proportional optical bounds: CJK glyphs occupy ~95% of the em box vs
  // ~70% x-height for Latin, so CJK starts at 0.92× while Latin starts at 0.98×.
  const natural = safeBase * (isCjk ? 0.92 : 0.98);
  const maxAdaptiveFont =
    kind === 'paragraph' && lineCount >= 2
      ? safeBase * (isCjk ? 1.08 : 1.04)
      : safeBase * 1.02;
  const minFont = Math.max(5.5, safeBase * 0.48);

  const budgetHeight = Math.max(boxHeightPx, maxHeightPx);
  // Reserve a 6% horizontal margin for CJK kinsoku (punctuation line-break)
  // rules and `text-align: justify` expansion so wrapped lines never clip.
  const usableWidth = Math.max(20, boxWidthPx * 0.94 - 2);

  const heightAt = (size: number, lh: number): number => {
    const lines = measureWrappedLines(
      text,
      size,
      usableWidth,
      fontFamily,
      fontWeight,
    );
    return lines * size * lh;
  };

  const fitsAt = (size: number, lh: number, limit = budgetHeight): boolean =>
    heightAt(size, lh) <= limit;

  // Case 1: Fits comfortably at natural size — check if a sparse multi-line
  // translation (e.g., compact Chinese replacing a verbose English paragraph)
  // should adapt gently upward to fill the column naturally without awkward gaps.
  if (fitsAt(natural, idealLineHeight)) {
    const naturalHeight = heightAt(natural, idealLineHeight);
    if (
      kind === 'paragraph' &&
      lineCount >= 2 &&
      boxHeightPx > safeBase * 2.2 &&
      naturalHeight < boxHeightPx * 0.72
    ) {
      const relaxedLineHeight = roundHundredth(
        Math.min(1.48, Math.max(idealLineHeight, 1.34)),
      );
      let lo = natural;
      let hi = maxAdaptiveFont;
      let best = natural;
      for (let i = 0; i < 8; i += 1) {
        const mid = (lo + hi) / 2;
        if (fitsAt(mid, relaxedLineHeight, boxHeightPx * 0.96)) {
          best = mid;
          lo = mid;
        } else {
          hi = mid;
        }
      }
      return {
        fontSize: roundTenth(best),
        minFontSize: roundTenth(minFont),
        lineHeight: relaxedLineHeight,
        minLineHeight: tightLineHeight,
        fontFamily,
        clipped: false,
      };
    }

    return {
      fontSize: roundTenth(natural),
      minFontSize: roundTenth(minFont),
      lineHeight: roundHundredth(idealLineHeight),
      minLineHeight: tightLineHeight,
      fontFamily,
      clipped: false,
    };
  }

  // Case 2: Try tightening line-height gradually before shrinking font size.
  if (fitsAt(natural, tightLineHeight)) {
    let loLh = tightLineHeight;
    let hiLh = idealLineHeight;
    let bestLh = tightLineHeight;
    for (let i = 0; i < 6; i += 1) {
      const midLh = (loLh + hiLh) / 2;
      if (fitsAt(natural, midLh)) {
        bestLh = midLh;
        loLh = midLh;
      } else {
        hiLh = midLh;
      }
    }
    return {
      fontSize: roundTenth(natural),
      minFontSize: roundTenth(minFont),
      lineHeight: roundHundredth(bestLh),
      minLineHeight: tightLineHeight,
      fontFamily,
      clipped: false,
    };
  }

  // Case 3: Binary-search the largest font size within [minFont, natural] that
  // fits cleanly inside `budgetHeight` at `tightLineHeight`.
  let lo = minFont;
  let hi = natural;
  let best = minFont;
  for (let i = 0; i < 10; i += 1) {
    const mid = (lo + hi) / 2;
    if (fitsAt(mid, tightLineHeight)) {
      best = mid;
      lo = mid;
    } else {
      hi = mid;
    }
  }

  return {
    fontSize: roundTenth(best),
    minFontSize: roundTenth(minFont),
    lineHeight: tightLineHeight,
    minLineHeight: tightLineHeight,
    fontFamily,
    clipped: !fitsAt(best, tightLineHeight),
  };
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function roundHundredth(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampFloat(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Sample background pixels around a normalized block rectangle on the rendered
 * PDF `<canvas>` so line masks seamlessly match white pages and shaded abstract
 * boxes while flagging colorful/non-uniform figure interiors.
 */
export function sampleBlockBackground(
  canvas: HTMLCanvasElement,
  rect: NormalizedRect,
): SampledBackground {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || canvas.width < 4 || canvas.height < 4) {
    return { color: '#ffffff', isFigureSurface: false };
  }

  const w = canvas.width;
  const h = canvas.height;
  const x0 = clampInt(Math.floor(rect.x * w) - 2, 0, w - 1);
  const x1 = clampInt(Math.ceil((rect.x + rect.width) * w) + 2, 0, w - 1);
  const y0 = clampInt(Math.floor(rect.y * h) - 2, 0, h - 1);
  const y1 = clampInt(Math.ceil((rect.y + rect.height) * h) + 2, 0, h - 1);
  const xm = Math.floor((x0 + x1) / 2);
  const ym = Math.floor((y0 + y1) / 2);

  const probePoints: Array<[number, number]> = [
    [x0, y0],
    [x1, y0],
    [x0, y1],
    [x1, y1],
    [xm, y0],
    [xm, y1],
    [x0, ym],
    [x1, ym],
  ];

  const samples: Array<[number, number, number]> = [];
  for (const [px, py] of probePoints) {
    try {
      const data = ctx.getImageData(px, py, 1, 1).data;
      const r = data[0] ?? 255;
      const g = data[1] ?? 255;
      const b = data[2] ?? 255;
      // Ignore dark ink pixels accidentally hit on the border.
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum > 140) {
        samples.push([r, g, b]);
      }
    } catch {
      return { color: '#ffffff', isFigureSurface: false };
    }
  }

  if (samples.length < 3) {
    return { color: '#ffffff', isFigureSurface: true };
  }

  const rs = samples.map((s) => s[0]).sort((a, b) => a - b);
  const gs = samples.map((s) => s[1]).sort((a, b) => a - b);
  const bs = samples.map((s) => s[2]).sort((a, b) => a - b);
  const mid = Math.floor(samples.length / 2);
  const mr = rs[mid] ?? 255;
  const mg = gs[mid] ?? 255;
  const mb = bs[mid] ?? 255;

  // Detect high color saturation or strong color spread across border samples
  // (typical of plots, heatmaps, and photos inside figures).
  const chroma = Math.max(mr, mg, mb) - Math.min(mr, mg, mb);
  const spread =
    Math.max(
      (rs[rs.length - 1] ?? mr) - (rs[0] ?? mr),
      (gs[gs.length - 1] ?? mg) - (gs[0] ?? mg),
      (bs[bs.length - 1] ?? mb) - (bs[0] ?? mb),
    );
  const isFigureSurface = chroma > 38 || spread > 55;

  return {
    color: `rgb(${mr}, ${mg}, ${mb})`,
    isFigureSurface,
  };
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
