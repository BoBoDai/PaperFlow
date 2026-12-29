import type { Paper } from '../types';
import type { Locale } from './i18n';

export const MAX_LOCAL_PDF_BYTES = 32 * 1024 * 1024;
export const MAX_INTERESTS = 8;
export const INTERESTS_KEY = 'paperflow.interests.v1';

export const DEFAULT_INTERESTS = [
  'large language models',
  'diffusion models',
  'computer vision',
  'reinforcement learning',
];

export function loadInterests(): string[] {
  try {
    const raw = localStorage.getItem(INTERESTS_KEY);
    if (raw === null) return [...DEFAULT_INTERESTS];

    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_INTERESTS];

    const seen = new Set<string>();
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .filter((item) => {
        const key = item.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, MAX_INTERESTS);
  } catch {
    return [...DEFAULT_INTERESTS];
  }
}

export function saveInterests(interests: string[]): void {
  try {
    localStorage.setItem(INTERESTS_KEY, JSON.stringify(interests));
  } catch {
    // Storage can be unavailable; the in-memory list still works.
  }
}

export function containsCjk(text: string): boolean {
  return /[㐀-䶿一-鿿豈-﫿]/.test(text);
}

export function formatRelativeDate(
  iso: string,
  nowMs = Date.now(),
  locale: Locale = 'zh',
): string {
  const datePart = iso.slice(0, 10);
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return datePart;

  const diffDays = Math.floor((nowMs - parsed) / 86_400_000);
  if (locale === 'en') {
    if (diffDays <= 0) return 'Today';
    if (diffDays === 1) return 'Yesterday';
    if (diffDays <= 14) return `${diffDays}d ago`;
    return datePart;
  }
  if (diffDays <= 0) return '今天';
  if (diffDays === 1) return '昨天';
  if (diffDays <= 14) return `${diffDays} 天前`;
  return datePart;
}

export function formatCompactCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return '0';
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (count >= 1_000) {
    return `${(count / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(Math.round(count));
}

export function paperPrimaryUrl(paper: Paper): string {
  if (paper.pdf_url) return paper.pdf_url;
  if (paper.source === 'arxiv' && paper.id) {
    return `https://arxiv.org/abs/${paper.id}`;
  }
  return '';
}

export function formatBibtex(paper: Paper): string {
  const year = paper.published.slice(0, 4) || '2026';
  const firstAuthor =
    (paper.authors[0] ?? 'paper')
      .split(/\s+/)
      .pop()
      ?.replace(/[^a-zA-Z0-9]/g, '')
      .toLowerCase() || 'paper';
  const firstWord = (
    paper.title.match(/[a-zA-Z0-9]+/)?.[0] ?? 'work'
  ).toLowerCase();
  const citeKey = `${firstAuthor}${year}${firstWord}`;
  const authors = paper.authors.join(' and ');
  const entryType = paper.venue ? 'article' : 'misc';
  const fields: string[] = [
    `  title = {${paper.title}}`,
    `  author = {${authors}}`,
    `  year = {${year}}`,
  ];
  if (paper.venue) {
    fields.push(`  journal = {${paper.venue}}`);
  }
  if (paper.source === 'arxiv' && paper.id) {
    fields.push(`  eprint = {${paper.id}}`, '  archivePrefix = {arXiv}');
  }
  const url = paperPrimaryUrl(paper);
  if (url) {
    fields.push(`  url = {${url}}`);
  }
  return `@${entryType}{${citeKey},\n${fields.join(',\n')}\n}`;
}

export function looksLikePdfBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 1028);
  for (let i = 0; i + 4 < limit; i += 1) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      return true;
    }
  }
  return false;
}

export function localPdfId(name: string, bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const sampleLen = Math.min(bytes.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    hash ^= bytes[i] ?? 0;
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= bytes.length;
  return `local:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Normalize a paper title for cross-source deduplication.
 * Mirrors Rust `Paper::dedup_key` by replacing punctuation runs with spaces
 * so hyphenated variants ("Self-Supervised" vs "Self Supervised") match.
 */
export function titleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

export function mergeUniquePapers(existing: Paper[], incoming: Paper[]): Paper[] {
  const ids = new Set(existing.map((paper) => paper.id));
  const titles = new Set(existing.map((paper) => titleKey(paper.title)));
  const merged = [...existing];

  for (const paper of incoming) {
    const key = titleKey(paper.title);
    if (ids.has(paper.id) || titles.has(key)) continue;
    ids.add(paper.id);
    titles.add(key);
    merged.push(paper);
  }

  return merged.sort(
    (a, b) =>
      Date.parse(b.published) - Date.parse(a.published) ||
      a.id.localeCompare(b.id),
  );
}
