import { getCachedReview, isTauri, listPaperNotes } from '../api/ipc';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useI18n } from '../hooks/useI18n';
import type { PaperFlags } from '../hooks/useLibrary';
import { formatReadingNoteMarkdown } from '../lib/exportMarkdown';
import { formatBibtex, paperPrimaryUrl } from '../lib/papers';
import type { Paper, PaperNote, ReviewResult, Summary } from '../types';
import type { AiPanelTab } from './AiPanel';
import CitationsSection from './CitationsSection';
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
  onOpenReader: (tab: AiPanelTab) => void;
  onToggleSave: (paper: Paper) => void;
  onToggleRead: (paper: Paper) => void;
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
  onCancelSummary,
  onRetrySummary,
  onOpenSettings,
}: PaperDetailPanelProps) {
  const { locale, t } = useI18n();
  const { copiedKey: copiedAction, copy } = useCopyFeedback<
    'link' | 'bibtex' | 'markdown'
  >();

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

  const exportMarkdownNote = async () => {
    let notes: PaperNote[] = [];
    let review: ReviewResult | null = null;
    if (isTauri()) {
      try {
        [notes, review] = await Promise.all([
          listPaperNotes(paper.id),
          getCachedReview(paper.id, 'full_text', locale).then(
            (full) => full ?? getCachedReview(paper.id, 'abstract', locale),
          ),
        ]);
      } catch {
        // Notes and cached review are optional when exporting reading notes.
      }
    }
    const markdown = formatReadingNoteMarkdown({
      paper,
      summary,
      review,
      notes,
      t,
    });
    await copy('markdown', markdown);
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
      <p className="m-0 text-xs text-fg-dim">
        {paper.authors.join(', ')}
        {paper.venue && ` · ${paper.venue}`}
        {` · ${t.sourceLabel(paper.source)}`}
        {flags?.last_page && flags.last_page > 1
          ? ` · ${t.lastReadPage(flags.last_page)}`
          : ''}
      </p>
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
          className="rounded-lg border border-accent bg-accent px-[18px] py-2 text-white disabled:opacity-45"
          onClick={() => onOpenReader('chat')}
          disabled={!paper.pdf_url}
        >
          {t.startReading}
        </button>
        <button
          className="rounded-lg border border-border px-[18px] py-2 text-fg-dim hover:border-accent hover:text-accent"
          onClick={() => onOpenReader('review')}
        >
          {t.reviewPerspective}
        </button>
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
          onClick={() => void exportMarkdownNote()}
        >
          {copiedAction === 'markdown' ? t.copiedMarkdown : t.exportMarkdown}
        </button>
      </div>
      {!paper.pdf_url && (
        <p className="m-0 text-xs text-fg-dim">{t.noPdfAvailable}</p>
      )}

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
            className="rounded-md border border-danger px-2.5 py-0.5 text-[11px] text-danger hover:bg-[rgba(255,122,122,0.12)]"
            onClick={onCancelSummary}
          >
            {t.stop}
          </button>
        ) : (
          summary && (
            <button
              className="rounded-md border border-border px-2.5 py-0.5 text-[11px] text-fg-dim hover:border-accent hover:text-accent"
              onClick={() => onRetrySummary(paper)}
            >
              {t.reanalyze}
            </button>
          )
        )}
      </div>

      {summaryBusy && !summaryStream && (
        <p className="px-4 py-6 text-[13px] text-fg-dim">{t.analyzing}</p>
      )}
      {summaryBusy && summaryStream && (
        <p className="mb-2.5 whitespace-pre-wrap">{summaryStream}</p>
      )}
      {!summaryBusy && !summary && summaryStream && (
        <p className="mb-2.5 whitespace-pre-wrap">{summaryStream}</p>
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
      {onSelectRelatedPaper && (
        <CitationsSection
          paper={paper}
          onOpenRelatedPaper={onSelectRelatedPaper}
        />
      )}
    </section>
  );
}
