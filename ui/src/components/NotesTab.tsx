import { useCallback, useEffect, useState } from 'react';

import {
  addPaperNote,
  deletePaperNote,
  getCachedReview,
  isTauri,
  listPaperNotes,
} from '../api/ipc';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useI18n } from '../hooks/useI18n';
import {
  downloadTextFile,
  formatReadingNoteMarkdown,
  suggestedMarkdownFilename,
} from '../lib/exportMarkdown';
import { ipcErrorMessage } from '../lib/ipcError';
import type { Paper, PaperNote, Summary } from '../types';

interface NotesTabProps {
  paper: Paper;
  active: boolean;
  currentPage: number;
  pdfReady: boolean;
  summary: Summary | null;
  draftQuote: string;
  draftQuotePage: number | null;
  onClearDraftQuote: () => void;
  onJumpToPage: (page: number) => void;
}

export default function NotesTab({
  paper,
  active,
  currentPage,
  pdfReady,
  summary,
  draftQuote,
  draftQuotePage,
  onClearDraftQuote,
  onJumpToPage,
}: NotesTabProps) {
  const { locale, t } = useI18n();
  const [notes, setNotes] = useState<PaperNote[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [noteText, setNoteText] = useState('');
  const [savedFileFeedback, setSavedFileFeedback] = useState(false);
  const { copiedKey, errorKey: copyErrorKey, copy } = useCopyFeedback<'export'>();

  const loadNotes = useCallback(async () => {
    if (!isTauri()) return;
    setLoading(true);
    setError(null);
    try {
      const list = await listPaperNotes(paper.id);
      setNotes(list);
    } catch (e: unknown) {
      setError(ipcErrorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [paper.id]);

  useEffect(() => {
    void loadNotes();
  }, [loadNotes]);

  const effectivePage =
    draftQuotePage ?? (pdfReady && currentPage > 0 ? currentPage : null);

  const handleSave = async () => {
    if (!isTauri() || saving) return;
    const trimmedQuote = draftQuote.trim();
    const trimmedNote = noteText.trim();
    if (!trimmedQuote && !trimmedNote) return;

    setSaving(true);
    setError(null);
    try {
      const saved = await addPaperNote(
        paper,
        effectivePage,
        trimmedQuote,
        trimmedNote,
      );
      setNotes((current) => [saved, ...current]);
      setNoteText('');
      onClearDraftQuote();
    } catch (e: unknown) {
      setError(ipcErrorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (noteId: number) => {
    if (!isTauri()) return;
    setError(null);
    try {
      await deletePaperNote(noteId);
      setNotes((current) => current.filter((item) => item.id !== noteId));
    } catch (e: unknown) {
      setError(ipcErrorMessage(e));
    }
  };

  const buildMarkdownExport = async () => {
    let review = null;
    if (isTauri()) {
      try {
        review =
          (await getCachedReview(paper.id, 'full_text', locale)) ??
          (await getCachedReview(paper.id, 'abstract', locale));
      } catch {
        // Cached review is optional when exporting reading notes.
      }
    }
    return formatReadingNoteMarkdown({
      paper,
      summary,
      review,
      notes,
      t,
    });
  };

  const handleExportMarkdown = async () => {
    const markdown = await buildMarkdownExport();
    await copy('export', markdown);
  };

  const handleSaveMarkdownFile = async () => {
    const markdown = await buildMarkdownExport();
    if (downloadTextFile(suggestedMarkdownFilename(paper), markdown)) {
      setSavedFileFeedback(true);
      window.setTimeout(() => setSavedFileFeedback(false), 1800);
    }
  };

  if (!active) return null;

  const canSave = Boolean(draftQuote.trim() || noteText.trim());

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2">
        <span className="text-xs text-fg-dim">{t.notesCount(notes.length)}</span>
        <div className="flex items-center gap-1.5">
          <button
            className="rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
            onClick={() => void handleExportMarkdown()}
          >
            {copiedKey === 'export' ? t.copiedMarkdown : t.notesExportBtn}
          </button>
          <button
            className="rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
            onClick={() => void handleSaveMarkdownFile()}
          >
            {savedFileFeedback ? t.savedMarkdownFile : t.saveMarkdownFile}
          </button>
        </div>
      </div>
      {copyErrorKey && (
        <div className="border-b border-border bg-bg px-4 py-1.5 text-xs text-danger">
          {t.copyFailed}
        </div>
      )}

      <div className="border-b border-border px-3.5 py-3">
        {draftQuote.trim() && (
          <div className="mb-2 rounded-lg border border-dashed border-accent bg-bg px-2.5 py-2">
            <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-fg-dim">
              <span>{t.notesQuoteLabel}</span>
              <button
                className="text-[11px] text-fg-dim hover:text-accent"
                onClick={onClearDraftQuote}
              >
                {t.notesClearQuote}
              </button>
            </div>
            <blockquote className="m-0 line-clamp-4 border-l-2 border-accent pl-2 text-xs text-fg">
              {draftQuote.trim()}
            </blockquote>
          </div>
        )}

        <textarea
          className="max-h-36 min-h-16 w-full resize-none rounded-lg border border-border bg-bg px-2.5 py-2 text-[13px] text-fg outline-none focus:border-accent"
          value={noteText}
          onChange={(event) => setNoteText(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              (event.metaKey || event.ctrlKey) &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              void handleSave();
            }
          }}
          placeholder={t.notesPlaceholder}
          maxLength={4000}
        />

        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="text-[11px] text-fg-dim">
            {effectivePage ? t.notesAttachPage(effectivePage) : ''}
          </span>
          <button
            className="rounded-md border border-accent bg-accent px-3.5 py-1 text-xs font-medium text-accent-fg disabled:opacity-45"
            disabled={!canSave || saving || !isTauri()}
            onClick={() => void handleSave()}
          >
            {saving ? t.notesSavingBtn : t.notesSaveBtn}
          </button>
        </div>

        {error && (
          <p className="mt-2 mb-0 text-xs text-danger">{error}</p>
        )}
      </div>

      <div className="flex-1 overflow-y-auto px-3.5 py-3">
        {loading && notes.length === 0 && (
          <p className="px-2 py-4 text-xs text-fg-dim">{t.notesLoading}</p>
        )}
        {!loading && notes.length === 0 && (
          <p className="px-2 py-4 text-[13px] text-fg-dim">{t.notesEmpty}</p>
        )}
        <div className="flex flex-col gap-2.5">
          {notes.map((item) => (
            <article
              key={item.id}
              className="rounded-lg border border-border bg-bg p-2.5 text-[13px]"
            >
              <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-fg-dim">
                <div className="flex items-center gap-2">
                  {item.page != null && item.page > 0 && (
                    <button
                      className="rounded-full border border-border px-2 py-0.5 text-[11px] text-accent hover:border-accent"
                      onClick={() => onJumpToPage(item.page!)}
                      title={t.notesJumpToPageTitle(item.page)}
                    >
                      {t.notesJumpToPage(item.page)}
                    </button>
                  )}
                  <span>{item.created_at.slice(0, 10)}</span>
                </div>
                <button
                  className="text-[11px] text-fg-dim hover:text-danger"
                  onClick={() => void handleDelete(item.id)}
                >
                  {t.notesDeleteBtn}
                </button>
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
    </div>
  );
}
