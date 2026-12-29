import { useCallback, useEffect, useRef, useState } from 'react';

import {
  cancelRequest,
  getCachedReview,
  isTauri,
  nextRequestId,
  reviewPaper,
} from '../api/ipc';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useI18n } from '../hooks/useI18n';
import type { Messages } from '../lib/i18n';
import { ipcErrorMessage } from '../lib/ipcError';
import type {
  Paper,
  PersonaId,
  PersonaOutcome,
  PersonaReview,
  ReviewResult,
  Stance,
} from '../types';

interface ReviewTabProps {
  paper: Paper;
  active: boolean;
  autoStart: boolean;
  pdfReady: boolean;
  pdfFailed: boolean;
  getFullText: (
    onProgress: (done: number, total: number) => void,
  ) => Promise<string>;
  onFollowUp: (question: string) => void;
}

const PERSONAS: PersonaId[] = ['rigor', 'repro', 'insight'];

const STANCE_STYLE: Record<Stance, string> = {
  support: 'border-ok/50 text-ok',
  borderline: 'border-accent/50 text-accent',
  oppose: 'border-danger/50 text-danger',
};

function findOutcome(
  review: ReviewResult | null,
  persona: PersonaId,
): PersonaOutcome | null {
  return (
    review?.outcomes.find((outcome) =>
      outcome.status === 'ok'
        ? outcome.review.persona === persona
        : outcome.persona === persona,
    ) ?? null
  );
}

function formatReviewMarkdown(
  paper: Paper,
  review: ReviewResult,
  t: Messages,
): string {
  const lines: string[] = [
    t.reviewReportTitle(paper.title),
    '',
    `- **${t.reviewReportVerdict}**: ${t.verdictLabel(review.verdict)}`,
    `- **${t.reviewReportScope}**: ${review.context === 'full_text' ? t.reviewScopeFull : t.reviewScopeAbstract}`,
    `- **${t.reviewReportModel}**: ${review.model || '—'}`,
    '',
  ];

  for (const persona of PERSONAS) {
    const meta = t.personaMeta(persona);
    const outcome = findOutcome(review, persona);
    lines.push(`## ${meta.label} (${meta.subtitle})`);

    if (!outcome) {
      lines.push(`- ${t.reviewReportNoResult}`, '');
      continue;
    }

    if (outcome.status === 'failed') {
      lines.push(`- ${t.reviewReportFailed(outcome.message)}`, '');
      continue;
    }

    const item: PersonaReview = outcome.review;
    lines.push(
      t.reviewReportStanceLine(t.stanceLabel(item.stance), item.confidence),
      `- **${t.reviewReportSummary}**: ${item.summary}`,
      `- **${t.riskiestClaim}**: ${item.riskiest_claim}`,
      `- **${t.wouldChangeMindLabel}**${item.would_change_mind}`,
    );

    if (item.concerns.length > 0) {
      lines.push(`- **${t.concernsHeading}**:`);
      for (const concern of item.concerns) {
        lines.push(`  - ${concern}`);
      }
    }
    if (item.strengths.length > 0) {
      lines.push(`- **${t.strengthsHeading}**:`);
      for (const strength of item.strengths) {
        lines.push(`  - ${strength}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}

export default function ReviewTab({
  paper,
  active,
  autoStart,
  pdfReady,
  pdfFailed,
  getFullText,
  onFollowUp,
}: ReviewTabProps) {
  const { locale, t } = useI18n();
  const [review, setReview] = useState<ReviewResult | null>(null);
  const [checkedCacheKey, setCheckedCacheKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [extracting, setExtracting] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const {
    copiedKey,
    errorKey: copyErrorKey,
    copy: copyWithFeedback,
  } = useCopyFeedback<'markdown'>();
  const copied = copiedKey === 'markdown';

  const requestIdRef = useRef(0);
  const activeTaskRef = useRef<string | null>(null);
  const autoStartedRef = useRef(false);

  const preferredContext = pdfReady ? 'full_text' : 'abstract';
  const expectedCacheKey = `${paper.id}:${preferredContext}:${locale}`;
  const cacheReadyForCurrentMode = checkedCacheKey === expectedCacheKey;

  useEffect(() => {
    autoStartedRef.current = false;
  }, [paper.id]);

  const cancelActive = useCallback(() => {
    requestIdRef.current += 1;
    if (activeTaskRef.current) {
      void cancelRequest(activeTaskRef.current);
      activeTaskRef.current = null;
    }
    setBusy(false);
    setExtracting(null);
  }, []);

  useEffect(() => {
    return () => {
      cancelActive();
    };
  }, [cancelActive]);

  const runReview = useCallback(
    async (mode: 'full_text' | 'abstract') => {
      cancelActive();
      const requestId = ++requestIdRef.current;
      setBusy(true);
      setError(null);

      try {
        let context: string | null = null;
        if (mode === 'full_text') {
          const text = await getFullText((done, total) => {
            if (requestId === requestIdRef.current) {
              setExtracting({ done, total });
            }
          });
          if (requestId !== requestIdRef.current) return;
          setExtracting(null);

          if (!text.trim()) {
            throw new Error(t.reviewNoPdfTextError);
          }
          context = text;
        }

        const taskId = nextRequestId('review');
        activeTaskRef.current = taskId;

        const result = await reviewPaper(
          { paper, context, language: locale },
          taskId,
        );
        if (activeTaskRef.current === taskId) {
          activeTaskRef.current = null;
        }
        if (requestId !== requestIdRef.current) return;
        setReview(result);
      } catch (reviewError: unknown) {
        if (requestId !== requestIdRef.current) return;
        setError(ipcErrorMessage(reviewError));
      } finally {
        if (requestId === requestIdRef.current) {
          setBusy(false);
          setExtracting(null);
        }
      }
    },
    [cancelActive, getFullText, locale, paper, t.reviewNoPdfTextError],
  );

  // Check SQLite review cache first so reopening a paper, transitioning from
  // loading -> pdfReady, or switching language restores any saved review before
  // auto-start can trigger a redundant LLM call.
  useEffect(() => {
    let cancelled = false;
    const key = `${paper.id}:${preferredContext}:${locale}`;
    if (!isTauri()) {
      setCheckedCacheKey(key);
      return;
    }

    getCachedReview(paper.id, preferredContext, locale)
      .then((cached) => {
        if (cancelled) return;
        const expectedVersion = locale === 'en' ? 'v1-en' : 'v1';
        if (cached) {
          setReview((current) => {
            if (
              current &&
              current.prompt_version === cached.prompt_version &&
              current.context === 'full_text' &&
              cached.context === 'abstract'
            ) {
              return current;
            }
            return cached;
          });
          autoStartedRef.current = true;
        } else {
          setReview((current) =>
            current && current.prompt_version !== expectedVersion
              ? null
              : current,
          );
        }
      })
      .catch(() => {
        // Cache lookup is best-effort.
      })
      .finally(() => {
        if (!cancelled) setCheckedCacheKey(key);
      });

    return () => {
      cancelled = true;
    };
  }, [paper.id, preferredContext, locale]);

  // When opened directly on the review tab, automatically start full-text
  // review once the PDF is ready (or abstract-only review if no PDF exists and
  // an abstract is available), unless a cached review was already loaded.
  useEffect(() => {
    if (
      !active ||
      !autoStart ||
      !cacheReadyForCurrentMode ||
      autoStartedRef.current ||
      review ||
      busy
    ) {
      return;
    }
    if (pdfReady) {
      autoStartedRef.current = true;
      void runReview('full_text');
    } else if ((!paper.pdf_url || pdfFailed) && paper.abstract_text.trim()) {
      autoStartedRef.current = true;
      void runReview('abstract');
    }
  }, [
    active,
    autoStart,
    cacheReadyForCurrentMode,
    pdfReady,
    pdfFailed,
    paper.pdf_url,
    paper.abstract_text,
    review,
    busy,
    runReview,
  ]);

  const copyMarkdown = () => {
    if (!review) return;
    void copyWithFeedback('markdown', formatReviewMarkdown(paper, review, t));
  };

  return (
    <div
      className={
        active ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'hidden'
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {review ? (
            <>
              <span className="rounded-full border border-border px-2 py-0.5 font-medium text-fg">
                {t.verdictLabel(review.verdict)}
              </span>
              <span className="text-fg-dim">
                {review.context === 'full_text'
                  ? t.reviewScopeFull
                  : t.reviewScopeAbstract}
              </span>
            </>
          ) : (
            <span className="text-fg-dim">{t.reviewIntroTagline}</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {busy ? (
            <button
              className="rounded-md border border-danger px-2.5 py-1 text-xs text-danger hover:bg-danger/12"
              onClick={cancelActive}
            >
              {t.stop}
            </button>
          ) : (
            <>
              {pdfReady && (
                <button
                  className="rounded-md border border-accent bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg hover:opacity-90"
                  onClick={() => void runReview('full_text')}
                >
                  {review?.context === 'full_text'
                    ? t.rerunFullReview
                    : review
                      ? t.upgradeFullReview
                      : t.startFullReview}
                </button>
              )}
              {paper.abstract_text.trim() &&
                (!pdfReady || review?.context === 'abstract') && (
                <button
                  className="rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
                  onClick={() => void runReview('abstract')}
                >
                  {review ? t.rerunAbstractReview : t.abstractOnlyReview}
                </button>
              )}
              {review && (
                <button
                  className="rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
                  onClick={() => void copyMarkdown()}
                >
                  {copied ? t.copied : t.copyReport}
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {copyErrorKey && (
        <div className="border-b border-border bg-bg px-4 py-1.5 text-xs text-danger">
          {t.copyFailed}
        </div>
      )}

      <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3.5">
        {busy && (
          <div className="rounded-lg border border-border bg-bg px-3.5 py-3 text-xs text-fg-dim">
            {extracting
              ? t.extractingFullText(extracting.done, extracting.total)
              : t.reviewRunningParallel}
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-danger px-3.5 py-2.5 text-[13px] text-danger">
            {error}
          </div>
        )}

        {!busy && !review && !error && (
          <div className="rounded-lg border border-dashed border-border px-3.5 py-4 text-xs leading-relaxed text-fg-dim">
            {pdfReady
              ? t.reviewEmptyPdfReady
              : paper.pdf_url && !pdfFailed
                ? t.reviewEmptyPdfLoading
                : t.reviewEmptyNoPdf}
          </div>
        )}

        {review &&
          PERSONAS.map((persona) => {
            const meta = t.personaMeta(persona);
            const outcome = findOutcome(review, persona);

            return (
              <section
                key={persona}
                className="rounded-[10px] border border-border bg-bg p-3 text-[13px] select-text"
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <span className="font-semibold text-fg">{meta.label}</span>
                    <span className="ml-1.5 text-[11px] text-fg-dim">
                      {meta.subtitle}
                    </span>
                  </div>
                  {outcome?.status === 'ok' && (
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[11px] ${STANCE_STYLE[outcome.review.stance]}`}
                    >
                      {t.stanceLabel(outcome.review.stance)} ·{' '}
                      {outcome.review.confidence}%
                    </span>
                  )}
                  {outcome?.status === 'failed' && (
                    <span className="rounded-full border border-danger/50 px-2 py-0.5 text-[11px] text-danger">
                      {t.failedBadge}
                    </span>
                  )}
                </div>

                {outcome?.status === 'failed' && (
                  <p className="mb-0 mt-2 text-xs text-danger">
                    {outcome.message}
                  </p>
                )}

                {outcome?.status === 'ok' && (
                  <div className="mt-2.5 space-y-2.5 text-[12.5px] leading-relaxed">
                    <p className="m-0 text-fg">{outcome.review.summary}</p>

                    <div className="rounded-lg border border-accent/35 bg-bg-raised px-2.5 py-2">
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-accent">
                          {t.riskiestClaim}
                        </span>
                        {pdfReady && (
                          <button
                            className="rounded border border-border px-1.5 py-0.5 text-[10.5px] text-fg-dim hover:border-accent hover:text-accent"
                            onClick={() =>
                              onFollowUp(
                                t.verifyClaimPrompt(
                                  outcome.review.riskiest_claim,
                                ),
                              )
                            }
                          >
                            {t.verifyInQa}
                          </button>
                        )}
                      </div>
                      <p className="m-0 text-fg">
                        {outcome.review.riskiest_claim}
                      </p>
                    </div>

                    {outcome.review.concerns.length > 0 && (
                      <div>
                        <div className="mb-1 text-[11px] font-medium text-fg-dim">
                          {t.concernsHeading}
                        </div>
                        <ul className="m-0 space-y-1 pl-4 text-fg">
                          {outcome.review.concerns.map((concern, index) => (
                            <li key={index}>{concern}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {outcome.review.strengths.length > 0 && (
                      <div>
                        <div className="mb-1 text-[11px] font-medium text-fg-dim">
                          {t.strengthsHeading}
                        </div>
                        <ul className="m-0 space-y-1 pl-4 text-fg-dim">
                          {outcome.review.strengths.map((strength, index) => (
                            <li key={index}>{strength}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    <div className="text-[11.5px] text-fg-dim">
                      <span className="font-medium text-fg">
                        {t.wouldChangeMindLabel}
                      </span>
                      {outcome.review.would_change_mind}
                    </div>
                  </div>
                )}
              </section>
            );
          })}

        {review && review.model && (
          <p className="m-0 text-[11px] text-fg-dim">
            {t.summaryMeta(review.model, review.prompt_version)}
          </p>
        )}
      </div>
    </div>
  );
}
