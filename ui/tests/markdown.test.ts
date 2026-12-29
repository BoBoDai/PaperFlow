import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  parseInlineMarkdown,
  parseMarkdownBlocks,
} from '../src/lib/markdown.ts';

describe('markdown parser', () => {
  it('parses headings, lists, blockquotes, paragraphs, and fenced code blocks', () => {
    const input = [
      '## Key Idea',
      '',
      'First line of paragraph.',
      'Second line of paragraph.',
      '',
      '- Bullet one',
      '- Bullet two',
      '',
      '1. Step one',
      '2. Step two',
      '',
      '> Quoted insight',
      '',
      '```python',
      'x = y + 1',
      '```',
    ].join('\n');

    const blocks = parseMarkdownBlocks(input);
    assert.deepEqual(blocks, [
      { type: 'heading', level: 2, text: 'Key Idea' },
      {
        type: 'paragraph',
        lines: ['First line of paragraph.', 'Second line of paragraph.'],
      },
      { type: 'ul', items: ['Bullet one', 'Bullet two'] },
      { type: 'ol', items: ['Step one', 'Step two'] },
      { type: 'blockquote', lines: ['Quoted insight'] },
      { type: 'code', lang: 'python', text: 'x = y + 1' },
    ]);
  });

  it('handles unclosed streaming code fences without throwing or dropping text', () => {
    const blocks = parseMarkdownBlocks('```rust\nlet x = 42;');
    assert.deepEqual(blocks, [
      { type: 'code', lang: 'rust', text: 'let x = 42;' },
    ]);
  });

  it('tokenizes bold, italic, inline code, and inline math while ignoring currency', () => {
    const tokens = parseInlineMarkdown(
      'Use **AdamW** with *cosine* decay, `lr=1e-4`, and $\\alpha + \\beta$.',
    );
    assert.deepEqual(tokens, [
      { type: 'text', text: 'Use ' },
      { type: 'bold', text: 'AdamW' },
      { type: 'text', text: ' with ' },
      { type: 'italic', text: 'cosine' },
      { type: 'text', text: ' decay, ' },
      { type: 'code', text: 'lr=1e-4' },
      { type: 'text', text: ', and ' },
      { type: 'math', text: '\\alpha + \\beta' },
      { type: 'text', text: '.' },
    ]);

    // Negative guard: currency figures must remain plain text, not math spans.
    const currency = parseInlineMarkdown('Costs between $50 and $100 per run.');
    assert.equal(
      currency.some((token) => token.type === 'math'),
      false,
    );
  });
});
