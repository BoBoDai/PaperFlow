import { useCallback, useEffect, useRef, useState } from 'react';

import { fetchPaperCitations, isTauri } from '../api/ipc';
import { useI18n } from '../hooks/useI18n';
import { ipcErrorMessage } from '../lib/ipcError';
import { formatCompactCount } from '../lib/papers';
import type { CitationGraph, Paper } from '../types';

interface CitationsSectionProps {
  paper: Paper;
  onOpenRelatedPaper: (paper: Paper) => void;
}

const MAX_CACHE_ENTRIES = 40;
const citationCache = new Map<string, CitationGraph>();

function putCache(paperId: string, graph: CitationGraph) {
  if (citationCache.size >= MAX_CACHE_ENTRIES && !citationCache.has(paperId)) {
    const oldest = citationCache.keys().next().value;
    if (oldest !== undefined) citationCache.delete(oldest);
  }
  citationCache.set(paperId, graph);
}

export default function CitationsSection({
  paper,
  onOpenRelatedPaper,
}: CitationsSectionProps) {
  const { t } = useI18n();
  const [graph, setGraph] = useState<CitationGraph | null>(
    () => citationCache.get(paper.id) ?? null,
  );
  const [tab, setTab] = useState<'citations' | 'references'>('citations');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  useEffect(() => {
    requestIdRef.current += 1;
    const cached = citationCache.get(paper.id) ?? null;
    setGraph(cached);
    setLoading(false);
    setError(null);
    if (cached && cached.citations.length === 0 && cached.references.length > 0) {
      setTab('references');
    } else {
      setTab('citations');
    }
  }, [paper.id]);

  const load = useCallback(async () => {
    if (!isTauri() || loading) return;
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const result = await fetchPaperCitations(paper, 15);
      if (requestId !== requestIdRef.current) return;
      putCache(paper.id, result);
      setGraph(result);
      if (result.citations.length === 0 && result.references.length > 0) {
        setTab('references');
      } else {
        setTab('citations');
      }
    } catch (e: unknown) {
      if (requestId !== requestIdRef.current) return;
      setError(ipcErrorMessage(e));
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
      }
    }
  }, [paper, loading]);

  const activeList =
    graph == null
      ? []
      : tab === 'citations'
        ? graph.citations
        : graph.references;

  return (
    <div className="mt-6 border-t border-border pt-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h4 className="m-0 text-xs font-semibold uppercase tracking-[0.6px] text-fg-dim">
            {t.citationsHeading}
          </h4>
          {graph?.openalex_id && (
            <span className="text-[11px] text-fg-dim">
              {t.citationsSummaryMeta(
                graph.cited_by_count,
                graph.references_total,
              )}
            </span>
          )}
        </div>
        <button
          className="rounded-md border border-border px-2.5 py-0.5 text-[11px] text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
          disabled={loading || !isTauri()}
          onClick={() => void load()}
        >
          {loading
            ? t.loadingCitations
            : graph
              ? t.refresh
              : t.loadCitations}
        </button>
      </div>

      {error && (
        <div className="mb-2 rounded-lg border border-danger px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      {!graph && !loading && !error && (
        <p className="m-0 text-xs text-fg-dim">{t.citationsIdleHint}</p>
      )}

      {graph && !graph.openalex_id && !loading && (
        <p className="m-0 text-xs text-fg-dim">{t.citationsNotIndexed}</p>
      )}

      {graph && graph.openalex_id && (
        <>
          <div className="mb-2.5 flex gap-1.5">
            <button
              className={`rounded-md border px-2.5 py-1 text-xs ${
                tab === 'citations'
                  ? 'border-accent bg-bg-hover font-medium text-fg'
                  : 'border-border text-fg-dim hover:border-accent hover:text-accent'
              }`}
              onClick={() => setTab('citations')}
            >
              {t.citingPapersTab(graph.citations.length)}
            </button>
            <button
              className={`rounded-md border px-2.5 py-1 text-xs ${
                tab === 'references'
                  ? 'border-accent bg-bg-hover font-medium text-fg'
                  : 'border-border text-fg-dim hover:border-accent hover:text-accent'
              }`}
              onClick={() => setTab('references')}
            >
              {t.referencedPapersTab(graph.references.length)}
            </button>
          </div>

          {activeList.length === 0 ? (
            <p className="m-0 text-xs text-fg-dim">{t.citationsEmptyList}</p>
          ) : (
            <div className="flex flex-col gap-1.5">
              {activeList.map((item) => (
                <button
                  key={item.paper.id}
                  className="block w-full rounded-lg border border-border bg-bg-raised px-3 py-2 text-left transition-colors hover:border-accent hover:bg-bg-hover"
                  onClick={() => onOpenRelatedPaper(item.paper)}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-[13px] font-medium leading-snug text-fg">
                      {item.paper.title}
                    </span>
                    {item.cited_by_count != null && (
                      <span
                        className="shrink-0 rounded-full border border-border px-1.5 py-px text-[10.5px] text-fg-dim"
                        title={t.trendingCitationsTitle}
                      >
                        ❞ {formatCompactCount(item.cited_by_count)}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 mb-0 text-[11.5px] text-fg-dim">
                    {item.paper.authors.length > 0 && (
                      <>
                        {item.paper.authors.slice(0, 2).join(', ')}
                        {item.paper.authors.length > 2 && t.etAl}
                        {' · '}
                      </>
                    )}
                    {item.paper.published.slice(0, 4)}
                    {item.paper.venue ? ` · ${item.paper.venue}` : ''}
                  </p>
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
