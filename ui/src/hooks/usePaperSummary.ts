import { useCallback, useEffect, useRef, useState } from 'react';

import {
  cancelRequest,
  getCachedSummary,
  isTauri,
  nextRequestId,
  summarizePaperStream,
} from '../api/ipc';
import type { Locale } from '../lib/i18n';
import { ipcErrorMessage } from '../lib/ipcError';
import type { Paper, Summary } from '../types';

export function usePaperSummary(
  locale: Locale,
  onPaperOpened: (paper: Paper) => void,
) {
  const [selected, setSelected] = useState<Paper | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summaryStream, setSummaryStream] = useState('');
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const summaryRequestId = useRef(0);
  const summaryTaskIdRef = useRef<string | null>(null);
  const summaryCacheRef = useRef(new Map<string, Summary>());
  const activeModelKeyRef = useRef('');
  const selectedRef = useRef<Paper | null>(null);
  selectedRef.current = selected;
  const lastLocaleRef = useRef<Locale>(locale);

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

  const loadSummaryFor = useCallback(
    async (paper: Paper, targetLocale: Locale, forceRefresh = false) => {
      cancelSummary();
      setSummaryError(null);
      setSummaryStream('');

      // Local PDFs imported without metadata have no abstract to summarize.
      if (paper.source === 'local' && !paper.abstract_text.trim()) {
        setSummary(null);
        setSummaryBusy(false);
        return;
      }

      const cacheKey = `${paper.id}::${activeModelKeyRef.current}::${targetLocale}`;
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
          const persisted = await getCachedSummary(paper.id, targetLocale);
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
          targetLocale,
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
    [cancelSummary],
  );

  const openPaper = useCallback(
    async (paper: Paper, forceRefresh = false) => {
      setSelected(paper);
      onPaperOpened(paper);
      await loadSummaryFor(paper, locale, forceRefresh);
    },
    [locale, onPaperOpened, loadSummaryFor],
  );

  /** Re-run summary in place without firing `onPaperOpened` (e.g. inside ReaderView). */
  const retrySummary = useCallback(
    async (paper: Paper) => {
      setSelected(paper);
      await loadSummaryFor(paper, locale, true);
    },
    [locale, loadSummaryFor],
  );

  // When the user switches UI language while a paper is selected, load the
  // cached or fresh summary in the newly selected language automatically.
  useEffect(() => {
    if (lastLocaleRef.current === locale) return;
    lastLocaleRef.current = locale;
    if (selectedRef.current) {
      void loadSummaryFor(selectedRef.current, locale, false);
    }
  }, [locale, loadSummaryFor]);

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
    retrySummary,
    cancelSummary,
    resetSelection,
    setActiveModelKey,
  };
}
