import { useCallback, useEffect, useRef, useState } from 'react';

import {
  cancelRequest,
  getCachedSummary,
  isTauri,
  nextRequestId,
  summarizePaperStream,
} from '../api/ipc';
import { ipcErrorMessage } from '../lib/ipcError';
import type { Paper, Summary } from '../types';

export function usePaperSummary(onPaperOpened: (paper: Paper) => void) {
  const [selected, setSelected] = useState<Paper | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summaryStream, setSummaryStream] = useState('');
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const summaryRequestId = useRef(0);
  const summaryTaskIdRef = useRef<string | null>(null);
  const summaryCacheRef = useRef(new Map<string, Summary>());
  const activeModelKeyRef = useRef('');

  const cancelSummary = useCallback(() => {
    summaryRequestId.current += 1;
    if (summaryTaskIdRef.current) {
      void cancelRequest(summaryTaskIdRef.current);
      summaryTaskIdRef.current = null;
    }
    setSummaryBusy(false);
  }, []);

  useEffect(() => {
    return () => {
      if (summaryTaskIdRef.current) {
        void cancelRequest(summaryTaskIdRef.current);
        summaryTaskIdRef.current = null;
      }
    };
  }, []);

  const resetSelection = useCallback(() => {
    cancelSummary();
    setSelected(null);
    setSummary(null);
    setSummaryStream('');
    setSummaryError(null);
  }, [cancelSummary]);

  const openPaper = useCallback(
    async (paper: Paper, forceRefresh = false) => {
      cancelSummary();
      setSelected(paper);
      setSummaryError(null);
      setSummaryStream('');
      onPaperOpened(paper);

      const cacheKey = `${paper.id}::${activeModelKeyRef.current}`;
      const cached = !forceRefresh
        ? summaryCacheRef.current.get(cacheKey)
        : undefined;
      if (cached) {
        setSummary(cached);
        setSummaryBusy(false);
        return;
      }

      const requestId = ++summaryRequestId.current;
      setSummary(null);
      setSummaryBusy(true);

      // Check persistent SQLite cache before calling the LLM.
      if (!forceRefresh && isTauri()) {
        try {
          const persisted = await getCachedSummary(paper.id);
          if (requestId !== summaryRequestId.current) return;
          if (persisted) {
            summaryCacheRef.current.set(cacheKey, persisted);
            setSummary(persisted);
            setSummaryBusy(false);
            return;
          }
        } catch {
          // Fall through to generate a fresh summary on cache error.
        }
      }

      const taskId = nextRequestId('summary');
      summaryTaskIdRef.current = taskId;

      try {
        const result = await summarizePaperStream(
          paper,
          (delta) => {
            if (requestId === summaryRequestId.current) {
              setSummaryStream((current) => current + delta);
            }
          },
          taskId,
        );
        if (requestId === summaryRequestId.current) {
          summaryCacheRef.current.set(cacheKey, result);
          setSummary(result);
        }
      } catch (e: unknown) {
        if (requestId === summaryRequestId.current) {
          setSummaryError(ipcErrorMessage(e));
        }
      } finally {
        if (summaryTaskIdRef.current === taskId) {
          summaryTaskIdRef.current = null;
        }
        if (requestId === summaryRequestId.current) {
          setSummaryBusy(false);
        }
      }
    },
    [cancelSummary, onPaperOpened],
  );

  const setActiveModelKey = useCallback((nextKey: string) => {
    if (nextKey !== activeModelKeyRef.current) {
      activeModelKeyRef.current = nextKey;
      summaryCacheRef.current.clear();
    }
  }, []);

  return {
    selected,
    summary,
    summaryBusy,
    summaryStream,
    summaryError,
    openPaper,
    cancelSummary,
    resetSelection,
    setActiveModelKey,
  };
}
