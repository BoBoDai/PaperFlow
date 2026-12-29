import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  formatReadingNoteMarkdown,
  suggestedMarkdownFilename,
  yamlString,
} from '../src/lib/exportMarkdown.ts';
import { messages } from '../src/lib/i18n.ts';
import type { Paper, PaperNote, ReviewResult, Summary } from '../src/types.ts';

const HAN_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

const samplePaper: Paper = {
  id: '2501.12345',
  title: 'Flow Matching: A "Fast" Path\nAcross Manifolds',
  authors: ['Alice Smith', 'Bob "Builder" Lee'],
  abstract_text: 'We study continuous normalizing flows.',
  categories: ['cs.LG', 'cs.CV'],
  published: '2025-01-15T10:00:00Z',
  pdf_url: 'https://arxiv.org/pdf/2501.12345',
  source: 'arxiv',
  venue: 'ICLR 2025',
};

const sampleSummary: Summary = {
  short: 'A concise summary of flow matching.',
  detailed: 'Detailed method and experimental breakdown.',
  key_points: ['First key point', 'Second key point'],
  model: 'deepseek-chat',
  prompt_version: 'v1-en',
};

const sampleReview: ReviewResult = {
  paper_id: '2501.12345',
  outcomes: [
    {
      status: 'ok',
      review: {
        persona: 'rigor',
        stance: 'support',
        confidence: 82,
        summary: 'Strong theoretical backing.',
        strengths: ['Clean proof'],
        concerns: ['Missing 10B scale test'],
        riskiest_claim: 'Scales linearly with dimension',
        would_change_mind: 'Large-scale benchmark failure',
        model: 'deepseek-chat',
      },
    },
    {
      status: 'failed',
      persona: 'repro',
      message: 'rate limit',
    },
  ],
  verdict: { kind: 'majority', stance: 'support' },
  context: 'full_text',
  model: 'deepseek-chat',
  prompt_version: 'v1-en',
};

const sampleNotes: PaperNote[] = [
  // Storage returns newest-first; export should emit chronologically.
  {
    id: 2,
    paper_id: '2501.12345',
    page: 7,
    quote: 'Table 2 shows 3x speedup.',
    note: 'Compare against DDIM on CIFAR-10.',
    created_at: '2025-02-02T09:00:00Z',
  },
  {
    id: 1,
    paper_id: '2501.12345',
    page: 2,
    quote: 'Eq. (4) defines the vector field.',
    note: 'Straight trajectory assumption.',
    created_at: '2025-02-01T08:00:00Z',
  },
];

describe('exportMarkdown', () => {
  it('escapes quotes, backslashes, and newlines in YAML frontmatter strings', () => {
    assert.equal(
      yamlString('A "quoted" \\ title\nline 2'),
      '"A \\"quoted\\" \\\\ title line 2"',
    );
  });

  it('exports full Obsidian-ready Markdown in English without CJK characters', () => {
    const md = formatReadingNoteMarkdown({
      paper: samplePaper,
      summary: sampleSummary,
      review: sampleReview,
      notes: sampleNotes,
      t: messages.en,
    });

    assert.ok(md.startsWith('---\n'));
    assert.ok(
      md.includes(
        'title: "Flow Matching: A \\"Fast\\" Path Across Manifolds"',
      ),
    );
    assert.ok(md.includes('venue: "ICLR 2025"'));
    assert.ok(md.includes('## Abstract'));
    assert.ok(md.includes('## Summary'));
    assert.ok(md.includes('- First key point'));
    assert.ok(md.includes('## Critical Review'));
    assert.ok(md.includes('### Rigor'));
    assert.ok(md.includes('### Reproducibility (Failed)'));
    assert.ok(md.includes('## Excerpts & Notes'));
    assert.ok(md.includes('> Eq. (4) defines the vector field.'));
    assert.ok(md.includes('```bibtex\n@article{'));

    // Chronological order: page 2 note must precede page 7 note.
    assert.ok(md.indexOf('Page 2') < md.indexOf('Page 7'));

    // Negative guard: English export must not leak Chinese copy.
    assert.equal(HAN_RE.test(md), false, 'unexpected CJK in English export');
  });

  it('omits empty summary, review, and notes sections cleanly in Chinese', () => {
    const md = formatReadingNoteMarkdown({
      paper: samplePaper,
      summary: null,
      review: null,
      notes: [],
      t: messages.zh,
    });

    assert.ok(md.includes('## 摘要'));
    assert.ok(md.includes('## BibTeX 引用'));
    assert.equal(md.includes('## 核心摘要'), false);
    assert.equal(md.includes('## 三视角审稿'), false);
    assert.equal(md.includes('## 摘录与笔记'), false);
  });

  it('builds safe .md filenames from paper titles and falls back cleanly', () => {
    assert.equal(
      suggestedMarkdownFilename(samplePaper),
      'Flow Matching A Fast Path Across Manifolds.md',
    );
    assert.equal(
      suggestedMarkdownFilename({ ...samplePaper, title: '', id: '' }),
      'paper-note.md',
    );
  });

  it('respects section toggles when customizing Markdown export preview', () => {
    const md = formatReadingNoteMarkdown({
      paper: samplePaper,
      summary: sampleSummary,
      review: sampleReview,
      notes: sampleNotes,
      t: messages.en,
      sections: {
        frontmatter: false,
        abstract: false,
        summary: true,
        review: false,
        notes: true,
        bibtex: false,
      },
    });

    assert.equal(md.startsWith('---'), false);
    assert.ok(md.startsWith('# Flow Matching'));
    assert.equal(md.includes('## Abstract'), false);
    assert.ok(md.includes('## Summary'));
    assert.equal(md.includes('## Critical Review'), false);
    assert.ok(md.includes('## Excerpts & Notes'));
    assert.equal(md.includes('## BibTeX'), false);
  });
});
