import { useCallback, useEffect, useRef, useState } from 'react';

import {
  cancelRequest,
  getCachedReview,
  nextRequestId,
  reviewPaper,
} from '../api/ipc';
import { ipcErrorMessage } from '../lib/ipcError';
import type {
  Paper,
  PersonaId,
  PersonaOutcome,
  PersonaReview,
  ReviewResult,
  ReviewVerdict,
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

const PERSONA_META: Record<
  PersonaId,
  { label: string; subtitle: string }
> = {
  rigor: { label: '严谨性', subtitle: '方法、消融与证据匹配' },
  repro: { label: '可复现性', subtitle: '数据、代码与实验细节' },
  insight: { label: '洞察力', subtitle: '创新性、差异化与价值' },
};

const STANCE_LABEL: Record<Stance, string> = {
  support: '支持',
  borderline: '中立',
  oppose: '反对',
};

const STANCE_STYLE: Record<Stance, string> = {
  support: 'border-ok/50 text-ok',
  borderline: 'border-accent/50 text-accent',
  oppose: 'border-danger/50 text-danger',
};

function verdictLabel(verdict: ReviewVerdict): string {
  switch (verdict.kind) {
    case 'consensus':
      return `共识 · ${STANCE_LABEL[verdict.stance]}`;
    case 'majority':
      return `多数 · ${STANCE_LABEL[verdict.stance]}`;
    case 'split':
      return '存在分歧';
    case 'incomplete':
      return '评审不完整';
  }
}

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

function formatReviewMarkdown(paper: Paper, review: ReviewResult): string {
  const lines: string[] = [
    `# 审稿报告：${paper.title}`,
    '',
    `- **结论**：${verdictLabel(review.verdict)}`,
    `- **审稿范围**：${review.context === 'full_text' ? '全文审稿' : '仅摘要预审（置信度 ≤ 70）'}`,
    `- **模型**：${review.model || '—'}`,
    '',
  ];

  for (const persona of PERSONAS) {
    const meta = PERSONA_META[persona];
    const outcome = findOutcome(review, persona);
    lines.push(`## ${meta.label}（${meta.subtitle}）`);

    if (!outcome) {
      lines.push('- 无结果', '');
      continue;
    }

    if (outcome.status === 'failed') {
      lines.push(`- 失败：${outcome.message}`, '');
      continue;
    }

    const item: PersonaReview = outcome.review;
    lines.push(
      `- **立场**：${STANCE_LABEL[item.stance]}（置信度 ${item.confidence}%）`,
      `- **总评**：${item.summary}`,
      `- **最脆弱主张**：${item.riskiest_claim}`,
      `- **何种证据会改变判断**：${item.would_change_mind}`,
    );

    if (item.concerns.length > 0) {
      lines.push('- **核心疑虑**：');
      for (const concern of item.concerns) {
        lines.push(`  - ${concern}`);
      }
    }
    if (item.strengths.length > 0) {
      lines.push('- **主要优点**：');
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
  const [review, setReview] = useState<ReviewResult | null>(null);
  const [cacheChecked, setCacheChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [extracting, setExtracting] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  const requestIdRef = useRef(0);
  const activeTaskRef = useRef<string | null>(null);
  const autoStartedRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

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
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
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
            throw new Error(
              'PDF 中未提取到可用文本（可能是扫描版），请改用「仅摘要预审」。',
            );
          }
          context = text;
        }

        const taskId = nextRequestId('review');
        activeTaskRef.current = taskId;

        const result = await reviewPaper({ paper, context }, taskId);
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
    [cancelActive, getFullText, paper],
  );

  // Check SQLite review cache first so reopening a paper restores its saved
  // review for the active model without spending tokens again.
  useEffect(() => {
    let cancelled = false;
    const preferredContext = pdfReady ? 'full_text' : 'abstract';

    getCachedReview(paper.id, preferredContext)
      .then((cached) => {
        if (cancelled) return;
        if (cached) {
          setReview((current) => {
            if (
              current &&
              current.context === 'full_text' &&
              cached.context === 'abstract'
            ) {
              return current;
            }
            return cached;
          });
          autoStartedRef.current = true;
        }
      })
      .catch(() => {
        // Cache lookup is best-effort.
      })
      .finally(() => {
        if (!cancelled) setCacheChecked(true);
      });

    return () => {
      cancelled = true;
    };
  }, [paper.id, pdfReady]);

  // When opened directly on the review tab, automatically start full-text
  // review once the PDF is ready (or abstract-only review if no PDF exists),
  // unless a cached review was already loaded.
  useEffect(() => {
    if (
      !active ||
      !autoStart ||
      !cacheChecked ||
      autoStartedRef.current ||
      review ||
      busy
    ) {
      return;
    }
    if (pdfReady) {
      autoStartedRef.current = true;
      void runReview('full_text');
    } else if (!paper.pdf_url || pdfFailed) {
      autoStartedRef.current = true;
      void runReview('abstract');
    }
  }, [
    active,
    autoStart,
    cacheChecked,
    pdfReady,
    pdfFailed,
    paper.pdf_url,
    review,
    busy,
    runReview,
  ]);

  const copyMarkdown = async () => {
    if (!review) return;
    try {
      await navigator.clipboard.writeText(formatReviewMarkdown(paper, review));
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1500);
    } catch {
      // Clipboard access can be denied; review cards remain selectable.
    }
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
                {verdictLabel(review.verdict)}
              </span>
              <span className="text-fg-dim">
                {review.context === 'full_text'
                  ? '全文审稿'
                  : '仅摘要预审 · 置信度 ≤ 70'}
              </span>
            </>
          ) : (
            <span className="text-fg-dim">
              从严谨性 / 可复现性 / 洞察力挑刺并核对原文
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {busy ? (
            <button
              className="rounded-md border border-danger px-2.5 py-1 text-xs text-danger hover:bg-[rgba(255,122,122,0.12)]"
              onClick={cancelActive}
            >
              停止
            </button>
          ) : (
            <>
              {pdfReady && (
                <button
                  className="rounded-md border border-accent bg-accent px-2.5 py-1 text-xs text-white hover:opacity-90"
                  onClick={() => void runReview('full_text')}
                >
                  {review?.context === 'full_text'
                    ? '重新全文审稿'
                    : review
                      ? '升级为全文重审'
                      : '开始全文审稿'}
                </button>
              )}
              {(!pdfReady || review?.context === 'abstract') && (
                <button
                  className="rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
                  onClick={() => void runReview('abstract')}
                >
                  {review ? '重审摘要' : '仅凭摘要预审'}
                </button>
              )}
              {review && (
                <button
                  className="rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
                  onClick={() => void copyMarkdown()}
                >
                  {copied ? '已复制' : '复制报告'}
                </button>
              )}
            </>
          )}
        </div>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3.5">
        {busy && (
          <div className="rounded-lg border border-border bg-bg px-3.5 py-3 text-xs text-fg-dim">
            {extracting
              ? `正在提取全文… ${extracting.done}/${extracting.total} 页`
              : '正在从严谨性、可复现性、洞察力三个视角并行审稿…'}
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
              ? 'PDF 已就绪，点击右上角「开始全文审稿」即可并排对照原文检查最脆弱主张、方法漏洞与复现风险。'
              : paper.pdf_url && !pdfFailed
                ? 'PDF 正在加载，完成后可一键全文审稿；也可以先点击「仅凭摘要预审」。'
                : '当前无可用 PDF，可点击「仅凭摘要预审」快速评估摘要层面的风险与疑点。'}
          </div>
        )}

        {review &&
          PERSONAS.map((persona) => {
            const meta = PERSONA_META[persona];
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
                      {STANCE_LABEL[outcome.review.stance]} ·{' '}
                      {outcome.review.confidence}%
                    </span>
                  )}
                  {outcome?.status === 'failed' && (
                    <span className="rounded-full border border-danger/50 px-2 py-0.5 text-[11px] text-danger">
                      失败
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
                          最脆弱主张
                        </span>
                        {pdfReady && (
                          <button
                            className="rounded border border-border px-1.5 py-0.5 text-[10.5px] text-fg-dim hover:border-accent hover:text-accent"
                            onClick={() =>
                              onFollowUp(
                                `请结合全文核实这一审稿质疑，并指出原文证据是否充分：「${outcome.review.riskiest_claim}」`,
                              )
                            }
                          >
                            去问答核实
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
                          核心疑虑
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
                          主要优点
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
                        何种证据会改变判断：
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
            模型 {review.model} · prompt {review.prompt_version}
          </p>
        )}
      </div>
    </div>
  );
}
