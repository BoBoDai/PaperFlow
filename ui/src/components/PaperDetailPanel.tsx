import { useEffect, useState } from 'react';

import { getCachedReview, isTauri, listPaperNotes } from '../api/ipc';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useI18n } from '../hooks/useI18n';
import type { PaperFlags } from '../hooks/useLibrary';
import {
  downloadTextFile,
  formatReadingNoteMarkdown,
  suggestedMarkdownFilename,
} from '../lib/exportMarkdown';
import { formatBibtex, paperPrimaryUrl } from '../lib/papers';
import type { Paper, PaperNote, ReviewResult, Summary } from '../types';
import type { AiPanelTab } from './AiPanel';
import CitationsSection from './CitationsSection';
import MarkdownText from './MarkdownText';
import SummaryBody from './SummaryBody';

interface PaperDetailPanelProps {
  paper: Paper | null;
  flags?: PaperFlags;
  summary: Summary | null;
  summaryBusy: boolean;
  summaryStream: string;
  summaryError: string | null;
  canGoBack?: boolean;
  onGoBack?: () => void;
  onSelectRelatedPaper?: (paper: Paper) => void;
  onOpenReader: (tab: AiPanelTab, page?: number) => void;
  onToggleSave: (paper: Paper) => void;
  onToggleRead: (paper: Paper) => void;
  onRemoveFromLibrary?: (paper: Paper) => void;
  onCancelSummary: () => void;
  onRetrySummary: (paper: Paper) => void;
  onOpenSettings: () => void;
}

export default function PaperDetailPanel({
  paper,
  flags,
  summary,
  summaryBusy,
  summaryStream,
  summaryError,
  canGoBack = false,
  onGoBack,
  onSelectRelatedPaper,
  onOpenReader,
  onToggleSave,
  onToggleRead,
  onRemoveFromLibrary,
  onCancelSummary,
  onRetrySummary,
  onOpenSettings,
}: PaperDetailPanelProps) {
  const { locale, t } = useI18n();
  const {
    copiedKey: copiedAction,
    errorKey: copyErrorKey,
    copy,
    resetFeedback,
  } = useCopyFeedback<'link' | 'bibtex' | 'markdown'>();
  const [savedFileFeedback, setSavedFileFeedback] = useState(false);
  const [notes, setNotes] = useState<PaperNote[]>([]);

  useEffect(() => {
    resetFeedback();
    setSavedFileFeedback(false);
    if (!paper || !isTauri()) {
      setNotes([]);
      return;
    }
    let cancelled = false;
    listPaperNotes(paper.id)
      .then((list) => {
        if (!cancelled) setNotes(list);
      })
      .catch(() => {
        if (!cancelled) setNotes([]);
      });
    return () => {
      cancelled = true;
    };
  }, [paper?.id, resetFeedback]);

  if (!paper) {
    return (
      <section className="overflow-y-auto px-6 py-5 max-[960px]:p-4">
        <p className="px-4 py-6 text-[13px] text-fg-dim">
          {t.selectPaperPrompt}
        </p>
      </section>
    );
  }

  const primaryUrl = paperPrimaryUrl(paper);
  const isLocalWithoutAbstract =
    paper.source === 'local' && !paper.abstract_text.trim();
  const metaParts: string[] = [];
  if (paper.authors.length > 0) metaParts.push(paper.authors.join(', '));
  if (paper.venue) metaParts.push(paper.venue);
  metaParts.push(t.sourceLabel(t.sourceDisplayName(paper.source)));
  if (flags?.last_page && flags.last_page > 1) {
    metaParts.push(t.lastReadPage(flags.last_page));
  }

  const buildMarkdownExport = async () => {
    let latestNotes = notes;
    let review: ReviewResult | null = null;
    if (isTauri()) {
      try {
        [latestNotes, review] = await Promise.all([
          listPaperNotes(paper.id),
          getCachedReview(paper.id, 'full_text', locale).then(
            (full) => full ?? getCachedReview(paper.id, 'abstract', locale),
          ),
        ]);
      } catch {
        // Notes and cached review are optional when exporting reading notes.
      }
    }
    return formatReadingNoteMarkdown({
      paper,
      summary,
      review,
      notes: latestNotes,
      t,
    });
  };

  const exportMarkdownCopy = async () => {
    const markdown = await buildMarkdownExport();
    await copy('markdown', markdown);
  };

  const exportMarkdownFile = async () => {
    const markdown = await buildMarkdownExport();
    if (downloadTextFile(suggestedMarkdownFilename(paper), markdown)) {
      setSavedFileFeedback(true);
      window.setTimeout(() => setSavedFileFeedback(false), 1800);
    }
  };

  return (
    <section className="overflow-y-auto px-6 py-5 max-[960px]:p-4">
      {canGoBack && onGoBack && (
        <button
          className="mb-2.5 rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
          onClick={onGoBack}
        >
          {t.backToPreviousPaper}
        </button>
      )}
      <h2 className="mb-1.5 text-xl leading-snug">{paper.title}</h2>
      <p className="m-0 text-xs text-fg-dim">{metaParts.join(' · ')}</p>
      <div className="mt-2.5 flex flex-wrap gap-1.5">
        {paper.categories.map((category) => (
          <span
            key={category}
            className="rounded-full border border-border px-2 py-0.5 text-[11.5px] text-fg-dim"
          >
            {category}
          </span>
        ))}
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          className="rounded-lg border border-accent bg-accent px-[18px] py-2 font-medium text-accent-fg disabled:opacity-45"
          onClick={() => onOpenReader('chat')}
          disabled={!paper.pdf_url}
        >
          {t.startReading}
        </button>
        {!isLocalWithoutAbstract && (
          <button
            className="rounded-lg border border-border px-[18px] py-2 text-fg-dim hover:border-accent hover:text-accent"
            onClick={() => onOpenReader('review')}
          >
            {t.reviewPerspective}
          </button>
        )}
        <button
          className={`rounded-lg border px-3 py-2 text-xs ${
            flags?.is_saved
              ? 'border-accent text-accent'
              : 'border-border text-fg-dim hover:border-accent hover:text-accent'
          }`}
          onClick={() => onToggleSave(paper)}
        >
          {flags?.is_saved ? t.savedAction : t.saveAction}
        </button>
        <button
          className="rounded-lg border border-border px-3 py-2 text-xs text-fg-dim hover:border-accent hover:text-accent"
          onClick={() => onToggleRead(paper)}
        >
          {flags?.is_read ? t.markUnread : t.markRead}
        </button>
        {primaryUrl && (
          <button
            className="rounded-lg border border-border px-3 py-2 text-xs text-fg-dim hover:border-accent hover:text-accent"
            onClick={() => void copy('link', primaryUrl)}
          >
            {copiedAction === 'link' ? t.copiedLink : t.copyLink}
          </button>
        )}
        <button
          className="rounded-lg border border-border px-3 py-2 text-xs text-fg-dim hover:border-accent hover:text-accent"
          onClick={() => void copy('bibtex', formatBibtex(paper))}
        >
          {copiedAction === 'bibtex' ? t.copiedBibtex : t.copyBibtex}
        </button>
        <button
          className="rounded-lg border border-border px-3 py-2 text-xs text-fg-dim hover:border-accent hover:text-accent"
          onClick={() => void exportMarkdownCopy()}
        >
          {copiedAction === 'markdown' ? t.copiedMarkdown : t.exportMarkdown}
        </button>
        <button
          className="rounded-lg border border-border px-3 py-2 text-xs text-fg-dim hover:border-accent hover:text-accent"
          onClick={() => void exportMarkdownFile()}
        >
          {savedFileFeedback ? t.savedMarkdownFile : t.saveMarkdownFile}
        </button>
        {onRemoveFromLibrary && (
          <button
            className="rounded-lg border border-border px-3 py-2 text-xs text-fg-dim hover:border-danger/60 hover:bg-danger/10 hover:text-danger"
            onClick={() => onRemoveFromLibrary(paper)}
          >
            {t.removeFromLibrary}
          </button>
        )}
      </div>

      {copyErrorKey && (
        <p className="mt-2 mb-0 text-xs text-danger">{t.copyFailed}</p>
      )}
      {!paper.pdf_url && (
        <p className="mt-2 mb-0 text-xs text-fg-dim">{t.noPdfAvailable}</p>
      )}

      {isLocalWithoutAbstract ? (
        <p className="mt-4 text-[13px] leading-relaxed text-fg-dim">
          {t.localPdfNoAbstractHint}
        </p>
      ) : (
        <>
          <h4 className="mb-2 mt-5 text-xs font-semibold uppercase tracking-[0.6px] text-fg-dim">
            {t.abstractHeading}
          </h4>
          <p className="mb-2.5 whitespace-pre-wrap">{paper.abstract_text}</p>

          <div className="mb-2 mt-5 flex items-center justify-between gap-2">
            <h4 className="m-0 text-xs font-semibold uppercase tracking-[0.6px] text-fg-dim">
              {t.llmAnalysisHeading}
            </h4>
            {summaryBusy ? (
              <button
                className="rounded-md border border-danger px-2.5 py-0.5 text-[11px] text-danger hover:bg-danger/12"
                onClick={onCancelSummary}
              >
                {t.stop}
              </button>
            ) : (
              <button
                className="rounded-md border border-border px-2.5 py-0.5 text-[11px] text-fg-dim hover:border-accent hover:text-accent"
                onClick={() => onRetrySummary(paper)}
              >
                {summary ? t.reanalyze : t.generateSummary}
              </button>
            )}
          </div>

          {summaryBusy && !summaryStream && (
            <p className="px-4 py-6 text-[13px] text-fg-dim">{t.analyzing}</p>
          )}
          {summaryBusy && summaryStream && (
            <MarkdownText content={summaryStream} className="mb-2.5" />
          )}
          {!summaryBusy && !summary && summaryStream && (
            <MarkdownText content={summaryStream} className="mb-2.5" />
          )}
          {summaryError && (
            <div className="my-2 flex items-center justify-between gap-2.5 rounded-lg border border-danger px-3 py-2 text-[12.5px] text-danger">
              <span>{summaryError}</span>
              <div className="flex shrink-0 gap-1.5">
                <button
                  className="rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
                  onClick={onOpenSettings}
                >
                  {t.openSettings}
                </button>
                <button
                  className="rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
                  onClick={() => onRetrySummary(paper)}
                >
                  {t.retry}
                </button>
              </div>
            </div>
          )}
          {summary && <SummaryBody summary={summary} />}
        </>
      )}

      {notes.length > 0 && (
        <div className="mt-6 border-t border-border pt-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h4 className="m-0 text-xs font-semibold uppercase tracking-[0.6px] text-fg-dim">
              {t.notesSectionHeading}
            </h4>
            <span className="text-[11px] text-fg-dim">
              {t.notesCount(notes.length)}
            </span>
          </div>
          <div className="flex flex-col gap-2">
            {notes.map((item) => (
              <article
                key={item.id}
                className="rounded-lg border border-border bg-bg-raised p-2.5 text-[13px]"
              >
                <div className="mb-1 flex items-center gap-2 text-[11px] text-fg-dim">
                  {item.page != null && item.page > 0 && (
                    <button
                      className="rounded-full border border-border px-2 py-0.5 text-[11px] text-accent hover:border-accent disabled:opacity-50"
                      disabled={!paper.pdf_url}
                      onClick={() => onOpenReader('notes', item.page!)}
                      title={t.notesJumpToPageTitle(item.page)}
                    >
                      {t.notesJumpToPage(item.page)}
                    </button>
                  )}
                  <span>{item.created_at.slice(0, 10)}</span>
                </div>
                {item.quote.trim() && (
                  <blockquote className="mb-1.5 mt-0 whitespace-pre-wrap border-l-2 border-accent pl-2 text-xs text-fg-dim select-text">
                    {item.quote}
                  </blockquote>
                )}
                {item.note.trim() && (
                  <p className="m-0 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-fg select-text">
                    {item.note}
                  </p>
                )}
              </article>
            ))}
          </div>
        </div>
      )}

      {onSelectRelatedPaper && paper.source !== 'local' && (
        <CitationsSection
          paper={paper}
          onOpenRelatedPaper={onSelectRelatedPaper}
        />
      )}
    </section>
  );
}
