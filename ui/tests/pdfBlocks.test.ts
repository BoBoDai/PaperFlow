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

  it('never bridges narrow IEEE two-column gutters (~0.024) and keeps multi-row tables untouched', () => {
    const raw: RawPdfTextItem[] = [];
    // Simulate a dense IEEE two-column page with a narrow gutter between x=0.488 and x=0.512 (gap=0.024).
    for (let i = 0; i < 6; i += 1) {
      const y = 0.12 + i * 0.015;
      raw.push(
        item(0.06, y, 0.25, y + 0.011, 'The tracking reward balances', 0.011),
        item(0.256, y, 0.488, y + 0.011, 'torque and velocity terms.', 0.011),
      );
      // Right column starts at 0.512 — only 0.024 across the gutter!
      raw.push(
        item(0.512, y, 0.72, y + 0.011, 'With the scale fixed instead,', 0.011),
        item(0.726, y, 0.94, y + 0.011, 'candidates separate cleanly.', 0.011),
      );
    }

    // Add a 4-row table inside the right column (x=0.512..0.94).
    const tableRows = [
      ['knee', '2', '200', '250', '6.59'],
      ['hip pitch', '2', '200', '200', '2.3'],
      ['hip roll', '2', '200', '90', '0.0052'],
      ['hip yaw', '2', '120', '90', '0.307'],
    ];
    tableRows.forEach((cols, r) => {
      const y = 0.3 + r * 0.015;
      raw.push(
        item(0.512, y, 0.59, y + 0.01, cols[0]!, 0.01),
        item(0.62, y, 0.65, y + 0.01, cols[1]!, 0.01),
        item(0.68, y, 0.73, y + 0.01, cols[2]!, 0.01),
        item(0.76, y, 0.81, y + 0.01, cols[3]!, 0.01),
        item(0.85, y, 0.91, y + 0.01, cols[4]!, 0.01),
      );
    });

    const blocks = buildPdfTextBlocks(raw);
    assert.equal(blocks.length, 2);

    // Block 1 must stay strictly inside the left column; Block 2 strictly in the right column.
    assert.ok(blocks[0]!.x + blocks[0]!.width <= 0.495);
    assert.ok(blocks[1]!.x >= 0.505);
    // Zero table labels ("hip pitch", "knee") may leak into translatable blocks.
    for (const block of blocks) {
      assert.equal(block.text.includes('hip pitch'), false);
      assert.equal(block.text.includes('knee'), false);
    }
  });

  it('preserves centered IEEE headings and keeps inline-math footnote lines whole', () => {
    const raw: RawPdfTextItem[] = [
      // Establish left column margin (x = 0.08..0.48) and right column (0.52..0.92).
      item(0.08, 0.12, 0.48, 0.132, 'First full prose line in the left column.', 0.011),
      item(0.08, 0.136, 0.48, 0.148, 'Second full prose line in the left column.', 0.011),
      item(0.08, 0.152, 0.46, 0.164, 'Third full prose line in the left column.', 0.011),
      // Centered IEEE section heading inside the left column (center ≈ 0.28).
      item(0.22, 0.2, 0.34, 0.214, 'V. RESULTS', 0.012),
      // 3-line table footnote in right column whose middle line contains inline math fonts.
      item(0.52, 0.12, 0.92, 0.131, 'Symbols are defined in Table I and torque', 0.01),
      {
        left: 0.52,
        top: 0.134,
        right: 0.92,
        bottom: 0.145,
        fontHeight: 0.01,
        text: '|q| (3), P99 that of |τq|. sb is activity as built',
        fontName: 'CMMI9',
      },
      item(0.52, 0.148, 0.89, 0.159, 'the required design over tasks and draws.', 0.01),
      item(0.52, 0.2, 0.92, 0.212, 'Another paragraph in the right column.', 0.011),
    ];

    const blocks = buildPdfTextBlocks(raw);
    const resultsHeading = blocks.find((b) => b.text === 'V. RESULTS');
    assert.ok(resultsHeading, 'expected centered heading V. RESULTS');
    assert.equal(resultsHeading.align, 'center');

    const footnote = blocks.find((b) => b.text.startsWith('Symbols are defined'));
    assert.ok(footnote, 'expected complete table footnote block');
    assert.equal(footnote.lineCount, 3);
    assert.ok(footnote.text.includes('activity as built'));
  });
});
