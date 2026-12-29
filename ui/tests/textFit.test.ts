import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  BODY_SERIF_FONT,
  HEADING_SANS_FONT,
  fitBlockTypography,
} from '../src/lib/textFit.ts';

describe('fitBlockTypography', () => {
  it('uses academic serif for paragraphs and sans-serif for headings/captions', () => {
    const body = fitBlockTypography(
      '视觉表示学习在多个基准测试中取得了显著进展。',
      240,
      40,
      44,
      11,
      'paragraph',
      false,
    );
    assert.equal(body.fontFamily, BODY_SERIF_FONT);
    assert.equal(body.clipped, false);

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
    );
    assert.ok(tight.fontSize < 11, `expected shrunk font, got ${tight.fontSize}`);
    assert.ok(tight.fontSize >= 7.2, `expected readable floor, got ${tight.fontSize}`);
  });
});
