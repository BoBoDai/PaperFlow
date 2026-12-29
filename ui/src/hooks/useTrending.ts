import { useCallback, useEffect, useRef, useState } from 'react';

import { fetchTrendingPapers, isTauri } from '../api/ipc';
import { ipcErrorMessage } from '../lib/ipcError';
import type {
  Paper,
  TrendingPaper,
  TrendingPeriod,
  TrendingResponse,
  TrendingSource,
} from '../types';

export const TRENDING_LIMIT = 30;

export function useTrending(
  active: boolean,
  syncStates: (papers: Paper[]) => void,
) {
  const [source, setSource] = useState<TrendingSource>('hugging_face');
  const [period, setPeriod] = useState<TrendingPeriod>('day');
  const [items, setItems] = useState<TrendingPaper[]>([]);
  const [windowLabel, setWindowLabel] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cacheRef = useRef(new Map<string, TrendingResponse>());
  const requestIdRef = useRef(0);

  const load = useCallback(
    async (
      nextSource: TrendingSource,
      nextPeriod: TrendingPeriod,
      forceRefresh = false,
    ) => {
      if (!isTauri()) return;
      const cacheKey = `${nextSource}:${nextPeriod}`;
      if (!forceRefresh) {
        const cached = cacheRef.current.get(cacheKey);
        if (cached) {
          // Invalidate any slower in-flight request from another source/period.
          requestIdRef.current += 1;
          setItems(cached.papers);
          setWindowLabel(cached.window_label || null);
          setError(null);
          setLoading(false);
          syncStates(cached.papers.map((entry) => entry.paper));
          return;
        }
      }

      const requestId = ++requestIdRef.current;
      if (!forceRefresh) {
        setItems([]);
        setWindowLabel(null);
      }
      setLoading(true);
      setError(null);
      try {
        const response = await fetchTrendingPapers(
          nextSource,
          nextPeriod,
          TRENDING_LIMIT,
        );
        if (requestId !== requestIdRef.current) return;
        cacheRef.current.set(cacheKey, response);
        setItems(response.papers);
        setWindowLabel(response.window_label || null);
        syncStates(response.papers.map((entry) => entry.paper));
      } catch (e: unknown) {
        if (requestId !== requestIdRef.current) return;
        setError(ipcErrorMessage(e));
        setItems([]);
        setWindowLabel(null);
      } finally {
        if (requestId === requestIdRef.current) {
          setLoading(false);
        }
      }
    },
    [syncStates],
  );

  useEffect(() => {
    if (!active) return;
    void load(source, period, false);
  }, [active, source, period, load]);

  const refresh = useCallback(() => {
    void load(source, period, true);
  }, [source, period, load]);

  return {
    source,
    setSource,
    period,
    setPeriod,
    items,
    windowLabel,
    loading,
    error,
    refresh,
  };
}
