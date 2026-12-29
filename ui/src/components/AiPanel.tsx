import { useEffect, useRef, useState } from 'react';

import {
  askPaperStream,
  cancelRequest,
  nextRequestId,
  translateTextStream,
} from '../api/ipc';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useI18n } from '../hooks/useI18n';
import { ipcErrorMessage } from '../lib/ipcError';
import type { Paper, QaScope, QaTurn, Summary, Translation } from '../types';
import MarkdownText from './MarkdownText';
import NotesTab from './NotesTab';
import ReviewTab from './ReviewTab';
import SummaryBody from './SummaryBody';

export type AiPanelTab = 'chat' | 'summary' | 'review' | 'notes';

interface AiPanelProps {
  paper: Paper;
  initialTab?: AiPanelTab;
  summary: Summary | null;
  summaryStream: string;
  summaryBusy: boolean;
  summaryError: string | null;
  onRetrySummary: () => void;
  currentPage: number;
  pdfReady: boolean;
  pdfFailed: boolean;
  selectionText: string;
  onClearSelection: () => void;
  onJumpToPage: (page: number) => void;
  getPageText: (page: number) => Promise<string>;
  getFullText: (
    onProgress: (done: number, total: number) => void,
  ) => Promise<string>;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  display?: string;
  scope: QaScope;
  page: number | null;
  error?: boolean;
  contextTruncated?: boolean;
  contextChars?: number;
  model?: string;
  streaming?: boolean;
  kind?: 'qa' | 'translation';
  source?: string;
  truncated?: boolean;
}

let messageSequence = 0;

function messageId(): string {
  messageSequence += 1;
  return `${Date.now()}-${messageSequence}`;
}

export default function AiPanel({
  paper,
  initialTab = 'chat',
  summary,
  summaryStream,
  summaryBusy,
  summaryError,
  onRetrySummary,
  currentPage,
  pdfReady,
  pdfFailed,
  selectionText,
  onClearSelection,
  onJumpToPage,
  getPageText,
  getFullText,
}: AiPanelProps) {
  const { locale, translationLanguage, t } = useI18n();
  const [tab, setTab] = useState<AiPanelTab>(initialTab);
  const [draftQuote, setDraftQuote] = useState('');
  const [draftQuotePage, setDraftQuotePage] = useState<number | null>(null);
  const [scope, setScope] = useState<'current_page' | 'full_paper'>(
    'current_page',
  );
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [translationBusy, setTranslationBusy] = useState(false);
  const { copiedKey: copiedId, copy: copyWithFeedback } = useCopyFeedback();
  const [extracting, setExtracting] = useState<{
    done: number;
    total: number;
  } | null>(null);

  const requestIdRef = useRef(0);
  const translateRequestIdRef = useRef(0);
  const activeAskTaskRef = useRef<string | null>(null);
  const activeTranslateTaskRef = useRef<string | null>(null);
  const translationCache = useRef(new Map<string, Translation>());
  const endRef = useRef<HTMLDivElement | null>(null);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const prevSelectionRef = useRef('');

  useEffect(() => {
    return () => {
      requestIdRef.current += 1;
      translateRequestIdRef.current += 1;
      if (activeAskTaskRef.current) {
        void cancelRequest(activeAskTaskRef.current);
        activeAskTaskRef.current = null;
      }
      if (activeTranslateTaskRef.current) {
        void cancelRequest(activeTranslateTaskRef.current);
        activeTranslateTaskRef.current = null;
      }
    };
  }, []);

  // Only jump to the chat tab when a fresh text selection appears (empty ->
  // non-empty), so users can freely switch to Summary/Review while text is selected.
  useEffect(() => {
    const prev = prevSelectionRef.current;
    prevSelectionRef.current = selectionText;
    if (!prev && selectionText && tabRef.current !== 'notes') {
      setTab('chat');
    }
  }, [selectionText]);

  const captureSelectionAsNote = () => {
    const quote = selectionText.trim();
    if (!quote) return;
    setDraftQuote(quote);
    setDraftQuotePage(pdfReady && currentPage > 0 ? currentPage : null);
    onClearSelection();
    setTab('notes');
  };

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages]);

  const stopActiveStream = () => {
    if (busy) {
      requestIdRef.current += 1;
      if (activeAskTaskRef.current) {
        void cancelRequest(activeAskTaskRef.current);
        activeAskTaskRef.current = null;
      }
      setBusy(false);
      setExtracting(null);
      setMessages((current) =>
        current.map((message) =>
          message.streaming
            ? {
                ...message,
                content: message.content || t.stoppedGeneration,
                streaming: false,
              }
            : message,
        ),
      );
    }
    if (translationBusy) {
      translateRequestIdRef.current += 1;
      if (activeTranslateTaskRef.current) {
        void cancelRequest(activeTranslateTaskRef.current);
        activeTranslateTaskRef.current = null;
      }
      setTranslationBusy(false);
      setMessages((current) =>
        current.map((message) =>
          message.streaming
            ? {
                ...message,
                content: message.content || t.stoppedTranslation,
                streaming: false,
              }
            : message,
        ),
      );
    }
  };

  const send = async (
    raw: string,
    mode: 'typed' | 'selection',
    overrideScope?: 'current_page' | 'full_paper',
  ) => {
    if (busy || translationBusy) return;

    const question =
      mode === 'selection' ? t.explainSelectionPrompt : raw.trim();
    if (!question) return;

    const effectiveScope = overrideScope ?? scope;
    const requestId = ++requestIdRef.current;
    const history: QaTurn[] = messages
      .filter(
        (message) =>
          message.kind !== 'translation' &&
          !message.error &&
          !message.streaming,
      )
      .slice(-6)
      .map(({ role, content }) => ({ role, content }));

    let qaScope: QaScope;
    let page: number | null = currentPage;

    if (mode === 'selection') {
      qaScope = 'selection';
    } else if (effectiveScope === 'current_page') {
      qaScope = 'current_page';
    } else {
      qaScope = 'full_paper';
      page = null;
    }

    const userMessage: ChatMessage = {
      id: messageId(),
      role: 'user',
      content: question,
      display: mode === 'selection' ? t.explainSelection : question,
      scope: qaScope,
      page,
    };

    const assistantId = messageId();
    if (mode === 'typed') setDraft('');
    setBusy(true);
    setTab('chat');
    setMessages((current) => [
      ...current,
      userMessage,
      {
        id: assistantId,
        role: 'assistant',
        content: '',
        scope: qaScope,
        page,
        streaming: true,
      },
    ]);

    let taskId: string | null = null;
    try {
      let context: string;

      if (mode === 'selection') {
        context = selectionText;
      } else if (effectiveScope === 'current_page') {
        context = await getPageText(currentPage);
      } else {
        context = await getFullText((done, total) => {
          if (requestId === requestIdRef.current) {
            setExtracting({ done, total });
          }
        });
      }

      if (!context.trim()) {
        throw new Error(t.noPdfTextError);
      }

      if (requestId !== requestIdRef.current) return;

      taskId = nextRequestId('ask');
      activeAskTaskRef.current = taskId;

      const response = await askPaperStream(
        {
          paper,
          question,
          scope: qaScope,
          context,
          page,
          history,
          language: locale,
        },
        (delta) => {
          if (requestId !== requestIdRef.current) return;
          setMessages((current) =>
            current.map((message) =>
              message.id === assistantId
                ? { ...message, content: message.content + delta }
                : message,
            ),
          );
        },
        taskId,
      );

      if (requestId !== requestIdRef.current) return;

      setMessages((current) =>
        current.map((message) =>
          message.id === assistantId
            ? {
                ...message,
                content: response.answer,
                scope: response.scope,
                page: response.page,
                contextTruncated: response.context_truncated,
                contextChars: response.context_chars,
                model: response.model,
                streaming: false,
              }
            : message,
        ),
      );

      if (mode === 'selection') onClearSelection();
    } catch (error: unknown) {
      if (requestId !== requestIdRef.current) return;

      setMessages((current) =>
        current.map((message) =>
          message.id === assistantId
            ? {
                ...message,
                content: ipcErrorMessage(error),
                error: true,
                streaming: false,
              }
            : message,
        ),
      );
    } finally {
      if (taskId && activeAskTaskRef.current === taskId) {
        activeAskTaskRef.current = null;
      }
      if (requestId === requestIdRef.current) {
        setBusy(false);
        setExtracting(null);
      }
    }
  };

  const translateSelection = async () => {
    const text = selectionText.trim();
    if (!text || busy || translationBusy) return;

    const requestId = ++translateRequestIdRef.current;
    const id = messageId();
    const cacheKey = `${translationLanguage}::${text}`;
    const cached = translationCache.current.get(cacheKey);

    setTab('chat');
    setTranslationBusy(true);
    setMessages((current) => [
      ...current,
      {
        id,
        role: 'assistant',
        content: cached?.text ?? '',
        scope: 'selection',
        page: currentPage,
        kind: 'translation',
        source: text,
        model: cached?.model,
        truncated: cached?.truncated,
        streaming: !cached,
      },
    ]);

    if (cached) {
      setTranslationBusy(false);
      return;
    }

    const taskId = nextRequestId('translate');
    activeTranslateTaskRef.current = taskId;

    try {
      const translation = await translateTextStream(
        { text, language: translationLanguage },
        (delta) => {
          if (requestId !== translateRequestIdRef.current) return;
          setMessages((current) =>
            current.map((message) =>
              message.id === id
                ? { ...message, content: message.content + delta }
                : message,
            ),
          );
        },
        taskId,
      );

      if (requestId !== translateRequestIdRef.current) return;
      translationCache.current.set(cacheKey, translation);
      setMessages((current) =>
        current.map((message) =>
          message.id === id
            ? {
                ...message,
                content: translation.text,
                model: translation.model,
                truncated: translation.truncated,
                streaming: false,
              }
            : message,
        ),
      );
    } catch (error: unknown) {
      if (requestId !== translateRequestIdRef.current) return;
      setMessages((current) =>
        current.map((message) =>
          message.id === id
            ? {
                ...message,
                content: ipcErrorMessage(error),
                error: true,
                streaming: false,
              }
            : message,
        ),
      );
    } finally {
      if (activeTranslateTaskRef.current === taskId) {
        activeTranslateTaskRef.current = null;
      }
      if (requestId === translateRequestIdRef.current) {
        setTranslationBusy(false);
      }
    }
  };

  const copyTranslation = (message: ChatMessage) =>
    copyWithFeedback(message.id, message.content);

  const handleReviewFollowUp = (question: string) => {
    setTab('chat');
    setScope('full_paper');
    if (pdfReady && !busy && !translationBusy) {
      void send(question, 'typed', 'full_paper');
    } else {
      setDraft(question);
    }
  };

  return (
    <aside className="flex min-h-0 flex-1 flex-col bg-bg-raised">
      <div className="flex border-b border-border">
        <button
          className={`flex-1 border-b-2 px-3 py-2.5 text-[13px] ${
            tab === 'chat'
              ? 'border-accent text-fg'
              : 'border-transparent text-fg-dim'
          }`}
          onClick={() => setTab('chat')}
        >
          {t.tabChat}
        </button>
        <button
          className={`flex-1 border-b-2 px-3 py-2.5 text-[13px] ${
            tab === 'summary'
              ? 'border-accent text-fg'
              : 'border-transparent text-fg-dim'
          }`}
          onClick={() => setTab('summary')}
        >
          {t.tabSummary}
        </button>
        <button
          className={`flex-1 border-b-2 px-3 py-2.5 text-[13px] ${
            tab === 'review'
              ? 'border-accent text-fg'
              : 'border-transparent text-fg-dim'
          }`}
          onClick={() => setTab('review')}
        >
          {t.tabReview}
        </button>
        <button
          className={`flex-1 border-b-2 px-3 py-2.5 text-[13px] ${
            tab === 'notes'
              ? 'border-accent text-fg'
              : 'border-transparent text-fg-dim'
          }`}
          onClick={() => setTab('notes')}
        >
          {t.tabNotes}
        </button>
      </div>

      {tab === 'notes' && selectionText.trim() && (
        <div className="mx-3.5 mt-2 flex items-center justify-between gap-2 rounded-lg border border-dashed border-accent px-2.5 py-1.5 text-xs text-fg-dim">
          <span className="truncate">
            {t.selectionCount(selectionText.length)}
          </span>
          <button
            className="shrink-0 rounded-md border border-accent px-2.5 py-0.5 text-xs text-accent hover:bg-bg-hover"
            onClick={captureSelectionAsNote}
          >
            {t.saveExcerpt}
          </button>
        </div>
      )}

      <NotesTab
        paper={paper}
        active={tab === 'notes'}
        currentPage={currentPage}
        pdfReady={pdfReady}
        summary={summary}
        draftQuote={draftQuote}
        draftQuotePage={draftQuotePage}
        onClearDraftQuote={() => {
          setDraftQuote('');
          setDraftQuotePage(null);
        }}
        onJumpToPage={onJumpToPage}
      />

      <ReviewTab
        paper={paper}
        active={tab === 'review'}
        autoStart={initialTab === 'review'}
        pdfReady={pdfReady}
        pdfFailed={pdfFailed}
        getFullText={getFullText}
        onFollowUp={handleReviewFollowUp}
      />

      {tab === 'summary' && (
        <div className="flex-1 overflow-y-auto px-4 py-3.5">
          {paper.source === 'local' && !paper.abstract_text.trim() ? (
            <p className="px-2 py-4 text-[13px] leading-relaxed text-fg-dim">
              {t.localPdfNoAbstractHint}
            </p>
          ) : (
            <>
              {summaryBusy && !summaryStream && (
                <p className="px-4 py-6 text-[13px] text-fg-dim">
                  {t.analyzing}
                </p>
              )}
              {summaryBusy && summaryStream && (
                <MarkdownText content={summaryStream} className="mb-2.5" />
              )}
              {!summaryBusy && !summary && summaryStream && (
                <div className="space-y-3">
                  <MarkdownText content={summaryStream} />
                  {!summaryError && (
                    <button
                      className="rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
                      onClick={onRetrySummary}
                    >
                      {t.retrySummary}
                    </button>
                  )}
                </div>
              )}
              {!summaryBusy && summaryError && (
                <>
                  <div className="mb-3.5 rounded-lg border border-danger px-3.5 py-2.5 text-[13px] text-danger">
                    {summaryError}
                  </div>
                  <button
                    className="rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
                    onClick={onRetrySummary}
                  >
                    {t.retrySummary}
                  </button>
                </>
              )}
              {!summaryBusy && !summaryError && summary && (
                <SummaryBody summary={summary} />
              )}
              {!summaryBusy && !summaryError && !summary && !summaryStream && (
                <div className="space-y-3 px-2 py-4">
                  <p className="m-0 text-[13px] text-fg-dim">
                    {t.noSummaryYet}
                  </p>
                  <button
                    className="rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
                    onClick={onRetrySummary}
                  >
                    {t.generateSummary}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {tab === 'chat' && (
        <>
          <div className="flex flex-1 flex-col gap-3 overflow-y-auto px-4 py-3.5">
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border pb-2">
              <div className="flex gap-1">
                <button
                  className="rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent aria-pressed:border-accent aria-pressed:text-accent disabled:opacity-45"
                  aria-pressed={scope === 'current_page'}
                  onClick={() => setScope('current_page')}
                >
                  {t.scopeCurrentPage}
                </button>
                <button
                  className="rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent aria-pressed:border-accent aria-pressed:text-accent disabled:opacity-45"
                  aria-pressed={scope === 'full_paper'}
                  onClick={() => setScope('full_paper')}
                >
                  {t.scopeFullPaper}
                </button>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-fg-dim">
                  {scope === 'current_page'
                    ? t.scopePageIndicator(currentPage)
                    : t.scopeFullIndicator}
                </span>
                {messages.length > 0 && !busy && !translationBusy && (
                  <button
                    className="rounded border border-border px-1.5 py-0.5 text-[11px] text-fg-dim hover:border-accent hover:text-accent"
                    onClick={() => setMessages([])}
                  >
                    {t.clearChat}
                  </button>
                )}
              </div>
            </div>

            <div className="flex shrink-0 flex-col gap-2.5">
              {messages.length === 0 && (
                <p className="px-4 py-6 text-[13px] text-fg-dim">
                  {t.chatEmptyHint}
                </p>
              )}

              {messages.map((message) =>
                message.kind === 'translation' ? (
                  <div
                    key={message.id}
                    className={`max-w-[92%] self-start rounded-[10px] border px-2.5 py-2 text-[13px] leading-relaxed ${
                      message.error
                        ? 'border-danger text-danger'
                        : 'border-border bg-bg'
                    }`}
                  >
                    <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-fg-dim">
                      <span>{t.translationLabel}</span>
                      <div className="flex items-center gap-2">
                        {message.truncated && (
                          <span>{t.translationTruncated}</span>
                        )}
                        {!message.streaming && !message.error && (
                          <button
                            className="rounded border border-border px-1.5 py-0.5 text-[10px] text-fg-dim hover:border-accent hover:text-accent"
                            onClick={() => void copyTranslation(message)}
                          >
                            {copiedId === message.id ? t.copied : t.copy}
                          </button>
                        )}
                      </div>
                    </div>
                    {message.source && (
                      <div className="mb-1.5 line-clamp-2 text-[11px] text-fg-dim">
                        {message.source}
                      </div>
                    )}
                    <div className="whitespace-pre-wrap break-words select-text">
                      {message.content}
                      {message.streaming && !message.content && (
                        <span className="text-fg-dim">{t.translating}</span>
                      )}
                      {message.streaming && message.content && (
                        <span className="animate-[chat-blink_1s_steps(1)_infinite] text-accent">
                          ▍
                        </span>
                      )}
                    </div>
                    {message.model && (
                      <div className="mt-1.5 text-[11px] text-fg-dim">
                        {t.modelLabel(message.model)}
                      </div>
                    )}
                  </div>
                ) : (
                  <div
                    key={message.id}
                    className={`max-w-[92%] break-words rounded-[10px] border px-2.5 py-2 text-[13px] leading-relaxed select-text ${
                      message.role === 'user'
                        ? 'self-end whitespace-pre-wrap bg-bg-hover'
                        : 'self-start bg-bg'
                    } ${message.error ? 'border-danger text-danger' : 'border-border'}`}
                  >
                    {message.role === 'user' || message.error ? (
                      message.display ?? message.content
                    ) : (
                      <>
                        {message.content && (
                          <MarkdownText content={message.content} />
                        )}
                        {message.streaming && !message.content && (
                          <span className="text-fg-dim">{t.thinking}</span>
                        )}
                        {message.streaming && message.content && (
                          <span className="animate-[chat-blink_1s_steps(1)_infinite] text-accent">
                            ▍
                          </span>
                        )}
                      </>
                    )}
                    {message.contextTruncated && (
                      <div className="mt-1.5 text-[11px] text-fg-dim">
                        {t.contextTruncatedNotice(message.contextChars)}
                      </div>
                    )}
                    {message.role === 'assistant' &&
                      !message.streaming &&
                      !message.error && (
                        <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-fg-dim">
                          <span>
                            {message.model ? t.modelLabel(message.model) : ''}
                          </span>
                          <button
                            className="rounded border border-border px-1.5 py-0.5 text-[10px] text-fg-dim hover:border-accent hover:text-accent"
                            onClick={() => void copyTranslation(message)}
                          >
                            {copiedId === message.id ? t.copied : t.copy}
                          </button>
                        </div>
                      )}
                  </div>
                ),
              )}
              <div ref={endRef} />
            </div>
          </div>

          <div className="border-t border-border px-3 py-2.5">
            {selectionText && (
              <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-dashed border-accent px-2.5 py-2 text-xs text-fg-dim">
                <span className="truncate">
                  {t.selectionCount(selectionText.length)}
                </span>
                <div className="flex shrink-0 flex-wrap gap-1.5">
                  <button
                    className="rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
                    disabled={!selectionText.trim()}
                    onClick={captureSelectionAsNote}
                  >
                    {t.saveExcerpt}
                  </button>
                  <button
                    className="rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
                    disabled={
                      busy || translationBusy || !selectionText.trim()
                    }
                    onClick={() => void translateSelection()}
                  >
                    {translationBusy ? t.translating : t.translate}
                  </button>
                  <button
                    className="rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
                    disabled={busy || translationBusy || !pdfReady}
                    onClick={() => void send('', 'selection')}
                  >
                    {t.explainSelection}
                  </button>
                </div>
              </div>
            )}

            {extracting && (
              <p className="m-0 text-xs text-fg-dim">
                {t.extractingFullText(extracting.done, extracting.total)}
              </p>
            )}

            <textarea
              className="max-h-40 min-h-16 w-full resize-none rounded-lg border border-border bg-bg px-2.5 py-2 text-[13px] text-fg outline-none focus:border-accent disabled:opacity-60"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  void send(draft, 'typed');
                }
              }}
              placeholder={
                pdfReady
                  ? scope === 'current_page'
                    ? t.askCurrentPagePlaceholder
                    : t.askFullPaperPlaceholder
                  : t.pdfLoadingQaDisabled
              }
              disabled={!pdfReady || busy || translationBusy}
              maxLength={2000}
            />

            <div className="mt-2 flex items-center justify-between gap-2">
              <span className="text-xs text-fg-dim">
                {t.sendProviderNotice}
              </span>
              {busy || translationBusy ? (
                <button
                  className="rounded-md border border-danger px-4 py-[7px] text-[12.5px] text-danger hover:bg-danger/12"
                  onClick={stopActiveStream}
                >
                  {t.stop}
                </button>
              ) : (
                <button
                  className="rounded-md border border-accent bg-accent px-4 py-[7px] text-[12.5px] font-medium text-accent-fg disabled:opacity-45"
                  disabled={!pdfReady || !draft.trim()}
                  onClick={() => void send(draft, 'typed')}
                >
                  {t.send}
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </aside>
  );
}
