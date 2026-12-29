import { useCallback, useEffect, useRef, useState } from 'react';

import {
  deleteLibraryPaper,
  getPaperStates,
  isTauri,
  listLibrary,
  setPaperRead,
  toggleSavePaper,
} from '../api/ipc';
import { ipcErrorMessage } from '../lib/ipcError';
import type { LibraryFilter, LibraryPaper, Paper } from '../types';

export interface PaperFlags {
  is_saved: boolean;
  is_read: boolean;
  last_page?: number | null;
}

export function useLibrary(isLibraryView: boolean) {
  const [paperStates, setPaperStates] = useState<Record<string, PaperFlags>>(
    {},
  );
  const paperStatesRef = useRef(paperStates);
  paperStatesRef.current = paperStates;

  const [libraryFilter, setLibraryFilter] = useState<LibraryFilter>('all');
  const [libraryQuery, setLibraryQuery] = useState('');
  const [libraryPapers, setLibraryPapers] = useState<LibraryPaper[]>([]);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryError, setLibraryError] = useState<string | null>(null);

  const libraryRequestId = useRef(0);

  const syncStates = useCallback((list: Paper[]) => {
    if (!isTauri() || list.length === 0) return;
    const ids = list.map((item) => item.id);
    getPaperStates(ids)
      .then((states) => {
        if (states.length === 0) return;
        setPaperStates((current) => {
          const next = { ...current };
          for (const state of states) {
            next[state.id] = {
              is_saved: state.is_saved,
              is_read: state.is_read,
              last_page: state.last_page ?? next[state.id]?.last_page ?? null,
            };
          }
          return next;
        });
      })
      .catch(() => {
        // State badges are best-effort.
      });
  }, []);

  const loadLibrary = useCallback(
    async (filter: LibraryFilter, rawQuery: string) => {
      if (!isTauri()) return;
      const requestId = ++libraryRequestId.current;
      setLibraryLoading(true);
      setLibraryError(null);
      try {
        const rows = await listLibrary(filter, rawQuery.trim() || null, 150);
        if (requestId !== libraryRequestId.current) return;
        setLibraryPapers(rows);
        setPaperStates((current) => {
          const next = { ...current };
          for (const row of rows) {
            next[row.paper.id] = {
              is_saved: row.is_saved,
              is_read: row.is_read,
              last_page: row.last_page ?? next[row.paper.id]?.last_page ?? null,
            };
          }
          return next;
        });
      } catch (e: unknown) {
        if (requestId === libraryRequestId.current) {
          setLibraryError(ipcErrorMessage(e));
        }
      } finally {
        if (requestId === libraryRequestId.current) {
          setLibraryLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!isLibraryView) return;
    // Load immediately on initial entry or empty query to avoid an empty flash;
    // debounce only while the user is actively typing a search filter.
    if (!libraryQuery.trim()) {
      void loadLibrary(libraryFilter, libraryQuery);
      return;
    }
    const timer = window.setTimeout(() => {
      void loadLibrary(libraryFilter, libraryQuery);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [isLibraryView, libraryFilter, libraryQuery, loadLibrary]);

  const markReadOptimistic = useCallback((paper: Paper) => {
    if (!isTauri()) return;
    setPaperStates((current) => ({
      ...current,
      [paper.id]: {
        is_saved: current[paper.id]?.is_saved ?? false,
        is_read: true,
        last_page: current[paper.id]?.last_page ?? null,
      },
    }));
    void setPaperRead(paper, true).catch(() => {});
  }, []);

  const recordLastPage = useCallback((paperId: string, page: number) => {
    setPaperStates((current) => ({
      ...current,
      [paperId]: {
        is_saved: current[paperId]?.is_saved ?? false,
        is_read: current[paperId]?.is_read ?? true,
        last_page: page,
      },
    }));
  }, []);

  const toggleSave = useCallback(
    async (paper: Paper) => {
      if (!isTauri()) return;
      try {
        const nextSaved = await toggleSavePaper(paper);
        setPaperStates((current) => ({
          ...current,
          [paper.id]: {
            is_saved: nextSaved,
            is_read: current[paper.id]?.is_read ?? false,
            last_page: current[paper.id]?.last_page ?? null,
          },
        }));
        if (isLibraryView) {
          void loadLibrary(libraryFilter, libraryQuery);
        }
      } catch {
        // Ignore transient store errors.
      }
    },
    [isLibraryView, libraryFilter, libraryQuery, loadLibrary],
  );

  const toggleRead = useCallback(
    async (paper: Paper) => {
      if (!isTauri()) return;
      const nextRead = !(paperStatesRef.current[paper.id]?.is_read ?? false);
      try {
        await setPaperRead(paper, nextRead);
        setPaperStates((current) => ({
          ...current,
          [paper.id]: {
            is_saved: current[paper.id]?.is_saved ?? false,
            is_read: nextRead,
            last_page: current[paper.id]?.last_page ?? null,
          },
        }));
        if (isLibraryView) {
          void loadLibrary(libraryFilter, libraryQuery);
        }
      } catch {
        // Ignore transient store errors.
      }
    },
    [isLibraryView, libraryFilter, libraryQuery, loadLibrary],
  );

  const removePaper = useCallback(async (paperId: string): Promise<boolean> => {
    if (!isTauri()) return false;
    try {
      await deleteLibraryPaper(paperId);
      setLibraryPapers((current) =>
        current.filter((row) => row.paper.id !== paperId),
      );
      setPaperStates((current) => {
        if (!(paperId in current)) return current;
        const next = { ...current };
        delete next[paperId];
        return next;
      });
      return true;
    } catch {
      return false;
    }
  }, []);

  return {
    paperStates,
    libraryFilter,
    setLibraryFilter,
    libraryQuery,
    setLibraryQuery,
    libraryPapers,
    libraryLoading,
    libraryError,
    syncStates,
    markReadOptimistic,
    recordLastPage,
    toggleSave,
    toggleRead,
    removePaper,
  };
}
