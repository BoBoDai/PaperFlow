import { useEffect, useMemo, useRef, useState } from 'react';

import { getCachedReview, isTauri, listPaperNotes } from '../api/ipc';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useI18n } from '../hooks/useI18n';
import {
  DEFAULT_EXPORT_SECTIONS,
  downloadTextFile,
  formatReadingNoteMarkdown,
  suggestedMarkdownFilename,
  type MarkdownExportSections,
} from '../lib/exportMarkdown';
import type { Paper, PaperNote, ReviewResult, Summary } from '../types';
import MarkdownText from './MarkdownText';

interface MarkdownExportModalProps {
  open: boolean;
  paper: Paper;
  summary: Summary | null;
  /** Optional already-loaded notes; refreshed from SQLite when opened in Tauri. */
  initialNotes?: PaperNote[];
  onClose: () => void;
}

type PreviewTab = 'rendered' | 'source';

function splitFrontmatter(markdown: string): {
  frontmatter: string | null;
  body: string;
} {
  if (!markdown.startsWith('---\n')) {
    return { frontmatter: null, body: markdown };
  }
  const endIdx = markdown.indexOf('\n---\n', 4);
  if (endIdx < 0) {
    return { frontmatter: null, body: markdown };
  }
  return {
    frontmatter: markdown.slice(0, endIdx + 4),
    body: markdown.slice(endIdx + 5).trimStart(),
  };
}

export default function MarkdownExportModal({
  open,
  paper,
  summary,
  initialNotes = [],
  onClose,
}: MarkdownExportModalProps) {
  const { locale, t } = useI18n();
  const [previewTab, setPreviewTab] = useState<PreviewTab>('rendered');
  const [sections, setSections] = useState<MarkdownExportSections>(
    DEFAULT_EXPORT_SECTIONS,
  );
  const [filename, setFilename] = useState(() =>
    suggestedMarkdownFilename(paper),
  );
  const [notes, setNotes] = useState<PaperNote[]>(initialNotes);
  const [review, setReview] = useState<ReviewResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [savedFeedback, setSavedFeedback] = useState(false);
  const savedTimerRef = useRef<number | null>(null);
  const initialNotesRef = useRef(initialNotes);
  initialNotesRef.current = initialNotes;

  const { copiedKey, errorKey, copy, resetFeedback } = useCopyFeedback<'md'>();

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    resetFeedback();
    setSavedFeedback(false);
    setFilename(suggestedMarkdownFilename(paper));
    const seedNotes = initialNotesRef.current;
    setNotes(seedNotes);
    setReview(null);

    if (!isTauri()) return;
    let cancelled = false;
    setLoading(true);
    Promise.all([
      listPaperNotes(paper.id).catch(() => seedNotes),
      getCachedReview(paper.id, 'full_text', locale)
        .then((full) => full ?? getCachedReview(paper.id, 'abstract', locale))
        .catch(() => null),
    ])
      .then(([loadedNotes, loadedReview]) => {
        if (cancelled) return;
        setNotes(loadedNotes);
        setReview(loadedReview);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, paper, locale, resetFeedback]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  const markdown = useMemo(
    () =>
      formatReadingNoteMarkdown({
        paper,
        summary,
        review,
        notes,
        t,
        sections,
      }),
    [paper, summary, review, notes, t, sections],
  );

  const { frontmatter, body } = useMemo(
    () => splitFrontmatter(markdown),
    [markdown],
  );

  const lineCount = useMemo(
    () => (markdown ? markdown.split('\n').length : 0),
    [markdown],
  );

  if (!open) return null;

  const toggleSection = (key: keyof MarkdownExportSections) => {
    setSections((current) => ({ ...current, [key]: !current[key] }));
  };

  const handleDownload = () => {
    const trimmed = filename.trim() || suggestedMarkdownFilename(paper);
    const finalName = trimmed.toLowerCase().endsWith('.md')
      ? trimmed
      : `${trimmed}.md`;
    if (downloadTextFile(finalName, markdown)) {
      setSavedFeedback(true);
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
      savedTimerRef.current = window.setTimeout(() => {
        savedTimerRef.current = null;
        setSavedFeedback(false);
      }, 1800);
    }
  };

  const sectionOptions: Array<{
    key: keyof MarkdownExportSections;
    label: string;
    available: boolean;
  }> = [
    { key: 'frontmatter', label: t.mdPreviewFrontmatter, available: true },
    {
      key: 'abstract',
      label: t.abstractHeading,
      available: Boolean(paper.abstract_text.trim()),
    },
    { key: 'summary', label: t.mdSummaryHeading, available: Boolean(summary) },
    { key: 'review', label: t.mdReviewHeading, available: Boolean(review) },
    {
      key: 'notes',
      label: `${t.mdNotesHeading} (${notes.length})`,
      available: notes.length > 0,
    },
    { key: 'bibtex', label: t.mdBibtexHeading, available: true },
  ];

  return (
    <div
      className="fixed inset-0 z-30 flex items-center justify-center bg-black/[0.55] p-6"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={t.mdPreviewTitle}
    >
      <div
        className="flex h-[min(680px,100%)] w-[min(860px,100%)] flex-col overflow-hidden rounded-[14px] border border-border bg-bg-raised shadow-[0_24px_80px_rgba(0,0,0,0.45)]"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex items-center justify-between gap-3 border-b border-border px-5 py-3.5">
          <div className="min-w-0">
            <h2 className="m-0 text-base font-semibold">{t.mdPreviewTitle}</h2>
            <p className="m-0 mt-0.5 truncate text-xs text-fg-dim">
              {paper.title}
            </p>
          </div>
          <button
            className="rounded-md px-2 py-1 text-base text-fg-dim hover:bg-bg-hover hover:text-fg"
            onClick={onClose}
            aria-label={t.close}
          >
            ✕
          </button>
        </header>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-bg px-5 py-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {sectionOptions.map((item) => (
              <button
                key={item.key}
                type="button"
                disabled={!item.available}
                onClick={() => toggleSection(item.key)}
                aria-pressed={item.available && sections[item.key]}
                className={`rounded-full border px-2.5 py-0.5 text-[11.5px] transition-colors disabled:opacity-35 ${
                  item.available && sections[item.key]
                    ? 'border-accent bg-accent/15 text-accent'
                    : 'border-border text-fg-dim hover:border-accent hover:text-fg'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="flex shrink-0 overflow-hidden rounded-md border border-border">
            <button
              type="button"
              className={`px-2.5 py-1 text-xs transition-colors ${
                previewTab === 'rendered'
                  ? 'bg-accent font-medium text-accent-fg'
                  : 'text-fg-dim hover:bg-bg-hover hover:text-fg'
              }`}
              onClick={() => setPreviewTab('rendered')}
            >
              {t.mdPreviewRenderedTab}
            </button>
            <button
              type="button"
              className={`px-2.5 py-1 text-xs transition-colors ${
                previewTab === 'source'
                  ? 'bg-accent font-medium text-accent-fg'
                  : 'text-fg-dim hover:bg-bg-hover hover:text-fg'
              }`}
              onClick={() => setPreviewTab('source')}
            >
              {t.mdPreviewSourceTab}
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {loading ? (
            <p className="py-6 text-xs text-fg-dim">{t.loading}</p>
          ) : previewTab === 'source' ? (
            <pre className="m-0 whitespace-pre-wrap break-words rounded-lg border border-border bg-bg p-4 font-mono text-xs leading-relaxed text-fg select-text">
              {markdown}
            </pre>
          ) : (
            <div className="space-y-4 rounded-lg border border-border bg-bg p-5 text-[13.5px] leading-relaxed select-text">
              {frontmatter && (
                <pre className="m-0 overflow-x-auto rounded-md border border-border bg-bg-raised px-3 py-2 font-mono text-[11.5px] leading-relaxed text-fg-dim">
                  {frontmatter}
                </pre>
              )}
              <MarkdownText content={body} />
            </div>
          )}
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <label className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-fg-dim">
              <span className="shrink-0">{t.mdPreviewFilenameLabel}</span>
              <input
                className="min-w-0 max-w-[280px] flex-1 rounded-md border border-border bg-bg px-2 py-1 font-mono text-xs text-fg outline-none focus:border-accent"
                value={filename}
                onChange={(event) => setFilename(event.target.value)}
                spellCheck={false}
              />
            </label>
            <span className="hidden shrink-0 text-[11px] text-fg-dim sm:inline">
              {t.mdPreviewStats(markdown.length, lineCount)}
            </span>
          </div>

          <div className="flex items-center gap-2">
            {errorKey && (
              <span className="text-xs text-danger">{t.copyFailed}</span>
            )}
            <button
              type="button"
              className="rounded-md border border-border px-3 py-1.5 text-xs text-fg-dim hover:border-accent hover:text-accent"
              onClick={() => void copy('md', markdown)}
            >
              {copiedKey === 'md' ? t.copiedMarkdown : t.mdPreviewCopyBtn}
            </button>
            <button
              type="button"
              className="rounded-md border border-accent bg-accent px-3.5 py-1.5 text-xs font-medium text-accent-fg hover:opacity-90"
              onClick={handleDownload}
            >
              {savedFeedback ? t.savedMarkdownFile : t.mdPreviewDownloadBtn}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
