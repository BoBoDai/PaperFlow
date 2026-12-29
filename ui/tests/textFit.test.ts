import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  BODY_SERIF_FONT,
  HEADING_SANS_FONT,
  MONO_CODE_FONT,
  fitBlockTypography,
} from '../src/lib/textFit.ts';

describe('fitBlockTypography', () => {
  it('inherits source font styles (serif, sans, mono) cleanly', () => {
    const body = fitBlockTypography(
      '视觉表示学习在多个基准测试中取得了显著进展。',
      240,
      40,
      44,
      11,
      'paragraph',
      false,
      { lineCount: 3, fontStyle: 'serif' },
    );
    assert.equal(body.fontFamily, BODY_SERIF_FONT);
    assert.equal(body.clipped, false);

    const sansBody = fitBlockTypography(
      '现代论文采用无衬线正文排版。',
      240,
      40,
      44,
      11,
      'paragraph',
      false,
      { lineCount: 2, fontStyle: 'sans' },
    );
    assert.equal(sansBody.fontFamily, HEADING_SANS_FONT);

    const monoBlock = fitBlockTypography(
      '算法 1：迭代更新策略参数。',
      240,
      24,
      28,
      10,
      'paragraph',
      false,
      { lineCount: 1, fontStyle: 'mono' },
    );
    assert.equal(monoBlock.fontFamily, MONO_CODE_FONT);

    const heading = fitBlockTypography(
      '1. 引言',
      200,
      18,
      22,
      13,
      'heading',
      true,
    );
    assert.equal(heading.fontFamily, HEADING_SANS_FONT);
    assert.equal(heading.clipped, false);
  });

  it('shrinks font size cleanly when translated text is taller than the box budget', () => {
    const longText =
      '本文提出了一种面向全景视觉理解的统一潜空间预测目标函数，在不增加任何推理开销的前提下显著提升了深度估计与语义分割精度。'.repeat(
        3,
      );
    const tight = fitBlockTypography(
      longText,
      180,
      42,
      44,
      12,
      'paragraph',
      false,
      { lineCount: 3 },
    );
    assert.ok(tight.fontSize < 11, `expected shrunk font, got ${tight.fontSize}`);
    assert.ok(tight.fontSize >= 5.5, `expected readable floor, got ${tight.fontSize}`);
  });

  it('scales proportionally with PDF zoom without arbitrary 9.5px/28px distortion', () => {
    // Zoomed-in 250% paper title (baseFontPx = 44) must NOT be capped at 28px.
    const zoomedTitle = fitBlockTypography(
      '统一全景视觉表示学习',
      900,
      64,
      72,
      44,
      'heading',
      true,
    );
    assert.ok(
      zoomedTitle.fontSize > 36,
      `expected zoomed title > 36px, got ${zoomedTitle.fontSize}`,
    );

    // Small 7.5px footnote must NOT bloat to 9.5px.
    const smallFootnote = fitBlockTypography(
      '注：所有实验均在单张 GPU 上完成训练。',
      260,
      12,
      14,
      7.5,
      'caption',
      false,
    );
    assert.ok(
      smallFootnote.fontSize <= 7.8,
      `expected footnote <= 7.8px, got ${smallFootnote.fontSize}`,
    );
  });

  it('adapts upward gently when a multi-line translation is much shorter than the source box', () => {
    const compactChinese =
      '本文方法显著降低了计算开销，同时保持高精度表现。';
    const sparse = fitBlockTypography(
      compactChinese,
      240,
      80,
      84,
      10,
      'paragraph',
      false,
      { lineCount: 6 },
    );
    assert.ok(
      sparse.fontSize > 9.2,
      `expected upward adaptation above natural 9.2px, got ${sparse.fontSize}`,
    );
    assert.ok(
      sparse.lineHeight >= 1.34,
      `expected relaxed lineHeight >= 1.34, got ${sparse.lineHeight}`,
    );
    assert.equal(sparse.clipped, false);
  });
});
