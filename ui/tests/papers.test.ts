import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DEFAULT_INTERESTS,
  INTERESTS_KEY,
  MAX_INTERESTS,
  containsCjk,
  formatBibtex,
  formatCompactCount,
  formatRelativeDate,
  loadInterests,
  localPdfId,
  looksLikePdfBytes,
  mergeUniquePapers,
  paperPrimaryUrl,
  titleKey,
} from '../src/lib/papers.ts';
import type { Paper } from '../src/types.ts';

function samplePaper(overrides: Partial<Paper> = {}): Paper {
  return {
    id: '2501.00001',
    title: 'Self-Supervised Diffusion Models',
    authors: ['Alice Smith', 'Bob Lee'],
    abstract_text: 'An abstract.',
    categories: ['cs.AI'],
    published: '2026-04-01T00:00:00Z',
    pdf_url: 'https://arxiv.org/pdf/2501.00001',
    source: 'arxiv',
    venue: null,
    ...overrides,
  };
}

describe('titleKey and mergeUniquePapers', () => {
  it('replaces punctuation with spaces to match Rust Paper::dedup_key', () => {
    assert.equal(
      titleKey('Self-Supervised: A/B Testing!'),
      titleKey('Self Supervised A B Testing'),
    );
    // Negative guard: hyphenated words must not collapse into one glued token.
    assert.notEqual(
      titleKey('Self-Supervised Learning'),
      'selfsupervised learning',
    );
  });

  it('deduplicates incoming papers by id and normalized title, sorted newest first', () => {
    const older = samplePaper({
      id: 'oa:1',
      title: 'Self Supervised Diffusion Models',
      source: 'openalex',
      published: '2026-03-01T00:00:00Z',
    });
    const existing = [
      samplePaper({
        id: '2501.00001',
        title: 'Self-Supervised Diffusion Models',
        published: '2026-03-10T00:00:00Z',
      }),
    ];
    const newer = samplePaper({
      id: '2501.00002',
      title: 'Another Paper',
      published: '2026-03-20T00:00:00Z',
    });

    const merged = mergeUniquePapers(existing, [older, newer]);
    assert.equal(merged.length, 2);
    assert.equal(merged[0]?.id, '2501.00002');
    assert.equal(merged[1]?.id, '2501.00001');
  });
});

describe('formatBibtex and paperPrimaryUrl', () => {
  it('generates valid arXiv misc entry with eprint metadata', () => {
    const bib = formatBibtex(samplePaper());
    assert.match(bib, /^@misc\{smith2026self,/);
    assert.match(bib, /eprint = \{2501\.00001\}/);
    assert.match(bib, /archivePrefix = \{arXiv\}/);
    assert.match(bib, /author = \{Alice Smith and Bob Lee\}/);
  });

  it('generates article entry when venue is present and omits arXiv fields for OpenAlex', () => {
    const bib = formatBibtex(
      samplePaper({
        id: 'W123',
        source: 'openalex',
        venue: 'NeurIPS',
        pdf_url: '',
      }),
    );
    assert.match(bib, /^@article\{/);
    assert.match(bib, /journal = \{NeurIPS\}/);
    assert.doesNotMatch(bib, /archivePrefix/);
    assert.doesNotMatch(bib, /url = /);
  });

  it('falls back to arXiv abs URL when pdf_url is empty', () => {
    const url = paperPrimaryUrl(samplePaper({ pdf_url: '' }));
    assert.equal(url, 'https://arxiv.org/abs/2501.00001');
  });
});

describe('PDF validation and hashing', () => {
  it('detects %PDF- header within the first 1024 bytes and rejects non-PDF bytes', () => {
    const valid = new Uint8Array([0x00, 0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]);
    assert.equal(looksLikePdfBytes(valid), true);

    const html = new TextEncoder().encode('<!doctype html><html></html>');
    assert.equal(looksLikePdfBytes(html), false);

    // Header past the 1024-byte scan window must be rejected.
    const late = new Uint8Array(1100);
    late.set([0x25, 0x50, 0x44, 0x46, 0x2d], 1030);
    assert.equal(looksLikePdfBytes(late), false);
  });

  it('computes deterministic local PDF ids with local: prefix', () => {
    const bytes = new TextEncoder().encode('%PDF-1.7 test content');
    const id1 = localPdfId('paper.pdf', bytes);
    const id2 = localPdfId('paper.pdf', bytes);
    const id3 = localPdfId('other.pdf', bytes);

    assert.match(id1, /^local:[0-9a-f]{8}$/);
    assert.equal(id1, id2);
    assert.notEqual(id1, id3);
  });
});

describe('date, CJK, and interests helpers', () => {
  it('formats relative dates cleanly', () => {
    const now = Date.parse('2026-04-10T12:00:00Z');
    assert.equal(formatRelativeDate('2026-04-10T01:00:00Z', now), '今天');
    assert.equal(formatRelativeDate('2026-04-09T01:00:00Z', now), '昨天');
    assert.equal(formatRelativeDate('2026-04-05T01:00:00Z', now), '5 天前');
    assert.equal(formatRelativeDate('2026-01-01T00:00:00Z', now), '2026-01-01');
  });

  it('detects CJK characters accurately', () => {
    assert.equal(containsCjk('扩散模型'), true);
    assert.equal(containsCjk('diffusion models'), false);
  });

  it('formats compact counts cleanly for upvotes, stars, and citations', () => {
    assert.equal(formatCompactCount(0), '0');
    assert.equal(formatCompactCount(-5), '0');
    assert.equal(formatCompactCount(290), '290');
    assert.equal(formatCompactCount(1000), '1k');
    assert.equal(formatCompactCount(1302), '1.3k');
    assert.equal(formatCompactCount(137862), '137.9k');
    assert.equal(formatCompactCount(1500000), '1.5M');
  });

  it('loads, deduplicates, and caps persisted interests with safe fallback', () => {
    const store = new Map<string, string>();
    const original = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
      },
    });

    try {
      assert.deepEqual(loadInterests(), DEFAULT_INTERESTS);

      store.set(
        INTERESTS_KEY,
        JSON.stringify([
          '  LLM ',
          'llm',
          '',
          'a',
          'b',
          'c',
          'd',
          'e',
          'f',
          'g',
          'h',
          'i',
        ]),
      );
      const loaded = loadInterests();
      assert.equal(loaded.length, MAX_INTERESTS);
      assert.equal(loaded[0], 'LLM');

      store.set(INTERESTS_KEY, '{corrupt json');
      assert.deepEqual(loadInterests(), DEFAULT_INTERESTS);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: original,
      });
    }
  });
});
