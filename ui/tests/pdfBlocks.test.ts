import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildPdfTextBlocks,
  type RawPdfTextItem,
} from '../src/lib/pdfBlocksCore.ts';

function item(
  left: number,
  top: number,
  right: number,
  bottom: number,
  text: string,
  fontHeight = 0.012,
): RawPdfTextItem {
  return { left, top, right, bottom, fontHeight, text };
}

describe('buildPdfTextBlocks', () => {
  it('merges paragraph lines, de-hyphenates, and orders two-column pages cleanly', () => {
    const raw: RawPdfTextItem[] = [
      // Running page number at bottom margin (must be skipped).
      item(0.49, 0.96, 0.51, 0.975, '3', 0.011),
      // Full-width title at top.
      item(0.15, 0.08, 0.85, 0.105, 'A Unified Framework for Latent', 0.02),
      // Left column heading + 3-line paragraph.
      item(0.08, 0.18, 0.25, 0.195, '1. Introduction', 0.015),
      item(0.08, 0.21, 0.47, 0.222, 'Visual repre-', 0.012),
      item(0.08, 0.226, 0.47, 0.238, 'sentation learning has progressed', 0.012),
      item(0.08, 0.242, 0.45, 0.254, 'rapidly across benchmarks.', 0.012),
      item(0.08, 0.27, 0.47, 0.282, 'Another left column sentence', 0.012),
      item(0.08, 0.286, 0.44, 0.298, 'explaining key empirical results.', 0.012),
      // Right column heading + paragraph (visually at same top y, must come AFTER left column).
      item(0.53, 0.18, 0.72, 0.195, '2. Related Work', 0.015),
      item(0.53, 0.21, 0.92, 0.222, 'Prior self-supervised methods', 0.012),
      item(0.53, 0.226, 0.92, 0.238, 'rely on heavy augmentation', 0.012),
      item(0.53, 0.242, 0.89, 0.254, 'pipelines during pretraining.', 0.012),
      item(0.53, 0.27, 0.91, 0.282, 'Figure 1: Overview of the', 0.011),
      item(0.53, 0.286, 0.86, 0.298, 'proposed training architecture.', 0.011),
      // Pure numeric table row (must be skipped to keep tables untouched).
      item(0.53, 0.34, 0.9, 0.352, '89.4 91.2 93.1 94.0 95.2', 0.011),
    ];

    const blocks = buildPdfTextBlocks(raw);

    assert.equal(blocks.length, 7);
    assert.equal(blocks[0]?.kind, 'heading');
    assert.equal(blocks[0]?.text, 'A Unified Framework for Latent');

    // Left column comes before right column.
    assert.equal(blocks[1]?.kind, 'heading');
    assert.equal(blocks[1]?.text, '1. Introduction');
    assert.equal(blocks[2]?.kind, 'paragraph');
    assert.ok(blocks[2]?.text.includes('representation learning'));
    assert.equal(
      blocks[3]?.text,
      'Another left column sentence explaining key empirical results.',
    );

    assert.equal(blocks[4]?.kind, 'heading');
    assert.equal(blocks[4]?.text, '2. Related Work');
    assert.equal(blocks[5]?.kind, 'paragraph');
    assert.equal(blocks[6]?.kind, 'caption');
    assert.match(blocks[6]?.text ?? '', /^Figure 1:/);
  });

  it('skips pure math equations and numeric rows while keeping captions', () => {
    const raw: RawPdfTextItem[] = [
      item(0.1, 0.2, 0.7, 0.215, 'L(θ) = ∑ ||f(x_i) - y_i||^2 + λ||θ||^2', 0.012),
      item(0.1, 0.3, 0.8, 0.312, '12.3  45.6  78.9  90.1  +1.4%', 0.011),
      item(0.1, 0.4, 0.8, 0.412, 'Table 1: Quantitative comparison across five datasets.', 0.011),
    ];

    const blocks = buildPdfTextBlocks(raw);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0]?.kind, 'caption');
    assert.match(blocks[0]?.text ?? '', /^Table 1:/);
  });

  it('skips LaTeX math-font lines and multi-column table rows, and clamps maxHeight against obstacles', () => {
    const raw: RawPdfTextItem[] = [
      // Body paragraph above a math equation.
      item(0.08, 0.2, 0.47, 0.212, 'We minimize the objective below', 0.012),
      item(0.08, 0.216, 0.45, 0.228, 'over all panoramic viewpoints.', 0.012),
      // Math-font equation right below the paragraph (obstacle at y=0.242).
      {
        left: 0.14,
        top: 0.242,
        right: 0.42,
        bottom: 0.258,
        fontHeight: 0.012,
        text: 'arg min E(x, y)',
        fontName: 'CMMI10',
      },
      // 3-column table row sharing one baseline (must be skipped).
      item(0.08, 0.32, 0.18, 0.332, 'Method', 0.011),
      item(0.26, 0.32, 0.34, 0.332, 'mIoU', 0.011),
      item(0.42, 0.32, 0.48, 0.332, 'FPS', 0.011),
      // Bold heading detected via fontName.
      {
        left: 0.08,
        top: 0.4,
        right: 0.3,
        bottom: 0.414,
        fontHeight: 0.012,
        text: 'Ablation Study',
        fontName: 'CMBX10',
      },
    ];

    const blocks = buildPdfTextBlocks(raw);
    assert.equal(blocks.length, 2);

    const para = blocks[0]!;
    assert.equal(para.lineRects.length, 2);
    // Paragraph maxBottom must stay strictly above the equation obstacle at y=0.242.
    assert.ok(para.y + para.maxHeight <= 0.242);

    const boldHeading = blocks[1]!;
    assert.equal(boldHeading.kind, 'heading');
    assert.equal(boldHeading.isBold, true);
  });
});
