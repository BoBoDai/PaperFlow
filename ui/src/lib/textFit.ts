import type { NormalizedRect, PdfBlockKind } from './pdfBlocksCore.ts';

/** Academic CJK + Latin serif stack matching LaTeX body typography. */
export const BODY_SERIF_FONT =
  "'Songti SC', 'Noto Serif SC', 'Source Han Serif SC', 'STSong', Georgia, serif";

/** Clean sans-serif stack for section headings and figure/table captions. */
export const HEADING_SANS_FONT =
  "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', 'Hiragino Sans GB', sans-serif";

export interface FittedTypography {
  fontSize: number;
  lineHeight: number;
  fontFamily: string;
  clipped: boolean;
}

export interface SampledBackground {
  /** CSS rgb(...) color matched to the underlying PDF page surface. */
  color: string;
  /** True when the pixels around the block look like a colorful/non-uniform figure. */
  isFigureSurface: boolean;
}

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
 * Binary-search the largest readable font size so `text` fits cleanly within
 * `boxWidthPx × maxHeightPx` without overflowing into adjacent blocks.
 */
export function fitBlockTypography(
  text: string,
  boxWidthPx: number,
  boxHeightPx: number,
  maxHeightPx: number,
  baseFontPx: number,
  kind: PdfBlockKind,
  isBold: boolean,
): FittedTypography {
  const fontFamily = kind === 'paragraph' ? BODY_SERIF_FONT : HEADING_SANS_FONT;
  const fontWeight: '400' | '600' =
    kind === 'heading' || isBold ? '600' : '400';

  const idealLineHeight = kind === 'heading' ? 1.18 : 1.24;
  const tightLineHeight = kind === 'heading' ? 1.12 : 1.16;

  const maxFont = Math.min(28, Math.max(9.5, baseFontPx * 1.02));
  const minFont = Math.max(7.2, Math.min(maxFont, baseFontPx * 0.58));
  const budgetHeight = Math.max(boxHeightPx, maxHeightPx);
  // Reserve a 6% horizontal margin for CJK kinsoku (punctuation line-break) rules
  // and `text-align: justify` expansion so wrapped lines never clip at the bottom.
  const usableWidth = Math.max(20, boxWidthPx * 0.94 - 2);

  const fitsAt = (size: number, lh: number): boolean => {
    const lines = measureWrappedLines(
      text,
      size,
      usableWidth,
      fontFamily,
      fontWeight,
    );
    return lines * size * lh <= budgetHeight;
  };

  // Fast path: fits comfortably at natural size.
  const natural = Math.min(maxFont, Math.max(minFont, baseFontPx * 0.94));
  if (fitsAt(natural, idealLineHeight)) {
    return {
      fontSize: roundTenth(natural),
      lineHeight: idealLineHeight,
      fontFamily,
      clipped: false,
    };
  }

  // Try slightly tighter line height before shrinking font size.
  if (fitsAt(natural, tightLineHeight)) {
    return {
      fontSize: roundTenth(natural),
      lineHeight: tightLineHeight,
      fontFamily,
      clipped: false,
    };
  }

  // Binary search within [minFont, natural] with tight line height.
  let lo = minFont;
  let hi = natural;
  let best = minFont;
  for (let i = 0; i < 8; i += 1) {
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
    lineHeight: tightLineHeight,
    fontFamily,
    clipped: !fitsAt(best, tightLineHeight),
  };
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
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
