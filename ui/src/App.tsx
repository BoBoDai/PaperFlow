import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';

import {
  browseFeed,
  cancelRequest,
  getCachedSummary,
  getLlmSettings,
  getPaperStates,
  health,
  isTauri,
  listLibrary,
  nextRequestId,
  searchPapers,
  setPaperRead,
  summarizePaperStream,
  toggleSavePaper,
} from './api/ipc';
import type { AiPanelTab } from './components/AiPanel';
import ReaderView from './components/ReaderView';
import SettingsPanel from './components/SettingsPanel';
import { ipcErrorMessage } from './lib/ipcError';
import type {
  LibraryFilter,
  LibraryPaper,
  LlmSettingsView,
  Paper,
  Source,
  Summary,
} from './types';

type Conn = 'checking' | 'ok' | 'error';
type View = 'feed' | 'search' | 'library';

const MAX_LOCAL_PDF_BYTES = 32 * 1024 * 1024;

const FEED_PAGE_SIZE = 12;
const SEARCH_PAGE_STEP = 15;
const SEARCH_MAX_LIMIT = 50;
const MAX_INTERESTS = 8;
const INTERESTS_KEY = 'paperflow.interests.v1';

const DEFAULT_INTERESTS = [
  'large language models',
  'diffusion models',
  'computer vision',
  'reinforcement learning',
];

function loadInterests(): string[] {
  try {
    const raw = localStorage.getItem(INTERESTS_KEY);
    if (raw === null) return [...DEFAULT_INTERESTS];

    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_INTERESTS];

    const seen = new Set<string>();
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .filter((item) => {
        const key = item.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, MAX_INTERESTS);
  } catch {
    return [...DEFAULT_INTERESTS];
  }
}

function saveInterests(interests: string[]): void {
  try {
    localStorage.setItem(INTERESTS_KEY, JSON.stringify(interests));
  } catch {
    // Storage can be unavailable; the in-memory list still works.
  }
}

function containsCjk(text: string): boolean {
  return /[㐀-䶿一-鿿豈-﫿]/.test(text);
}

function formatRelativeDate(iso: string): string {
  const datePart = iso.slice(0, 10);
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return datePart;

  const diffDays = Math.floor((Date.now() - parsed) / 86_400_000);
  if (diffDays <= 0) return '今天';
  if (diffDays === 1) return '昨天';
  if (diffDays <= 14) return `${diffDays} 天前`;
  return datePart;
}

function paperPrimaryUrl(paper: Paper): string {
  if (paper.pdf_url) return paper.pdf_url;
  if (paper.source === 'arxiv' && paper.id) {
    return `https://arxiv.org/abs/${paper.id}`;
  }
  return '';
}

function formatBibtex(paper: Paper): string {
  const year = paper.published.slice(0, 4) || '2026';
  const firstAuthor = (paper.authors[0] ?? 'paper')
    .split(/\s+/)
    .pop()
    ?.replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase() || 'paper';
  const firstWord = (paper.title.match(/[a-zA-Z0-9]+/)?.[0] ?? 'work').toLowerCase();
  const citeKey = `${firstAuthor}${year}${firstWord}`;
  const authors = paper.authors.join(' and ');
  const entryType = paper.venue ? 'article' : 'misc';
  const fields: string[] = [
    `  title = {${paper.title}}`,
    `  author = {${authors}}`,
    `  year = {${year}}`,
  ];
  if (paper.venue) {
    fields.push(`  journal = {${paper.venue}}`);
  }
  if (paper.source === 'arxiv' && paper.id) {
    fields.push(`  eprint = {${paper.id}}`, '  archivePrefix = {arXiv}');
  }
  const url = paperPrimaryUrl(paper);
  if (url) {
    fields.push(`  url = {${url}}`);
  }
  return `@${entryType}{${citeKey},\n${fields.join(',\n')}\n}`;
}

function looksLikePdfBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 1028);
  for (let i = 0; i + 4 < limit; i += 1) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      return true;
    }
  }
  return false;
}

function localPdfId(name: string, bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const sampleLen = Math.min(bytes.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    hash ^= bytes[i] ?? 0;
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= bytes.length;
  return `local:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

function titleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

function mergeUniquePapers(existing: Paper[], incoming: Paper[]): Paper[] {
  const ids = new Set(existing.map((paper) => paper.id));
  const titles = new Set(existing.map((paper) => titleKey(paper.title)));
  const merged = [...existing];

  for (const paper of incoming) {
    const key = titleKey(paper.title);
    if (ids.has(paper.id) || titles.has(key)) continue;
    ids.add(paper.id);
    titles.add(key);
    merged.push(paper);
  }

  return merged.sort(
    (a, b) =>
      Date.parse(b.published) - Date.parse(a.published) ||
      a.id.localeCompare(b.id),
  );
}

export default function App() {
  const [conn, setConn] = useState<Conn>('checking');
  const [connMsg, setConnMsg] = useState('');

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [activeProviderName, setActiveProviderName] = useState<string | null>(
    null,
  );

  const [view, setView] = useState<View>('feed');
  const [interests, setInterests] = useState<string[]>(() => loadInterests());
  const [interestDraft, setInterestDraft] = useState('');
  const [selectedInterest, setSelectedInterest] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [submittedQuery, setSubmittedQuery] = useState<string | null>(null);
  const [effectiveQuery, setEffectiveQuery] = useState<string | null>(null);
  const [searchLimit, setSearchLimit] = useState(SEARCH_PAGE_STEP);
  const [papers, setPapers] = useState<Paper[]>([]);
  const [selected, setSelected] = useState<Paper | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [copiedAction, setCopiedAction] = useState<'link' | 'bibtex' | null>(
    null,
  );

  const [searchBusy, setSearchBusy] = useState(false);
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summaryStream, setSummaryStream] = useState('');
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [readerOpen, setReaderOpen] = useState(false);
  const [readerInitialTab, setReaderInitialTab] = useState<AiPanelTab>('chat');
  const [error, setError] = useState<string | null>(null);

  const [feedPapers, setFeedPapers] = useState<Paper[]>([]);
  const [feedOffset, setFeedOffset] = useState(0);
  const [feedHasMore, setFeedHasMore] = useState(true);
  const [feedLoading, setFeedLoading] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [feedSource, setFeedSource] = useState<Source | null>(null);
  const [feedUpdatedAt, setFeedUpdatedAt] = useState<string | null>(null);
  const [unreadOnly, setUnreadOnly] = useState(false);

  const [paperStates, setPaperStates] = useState<
    Record<string, { is_saved: boolean; is_read: boolean }>
  >({});
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilter>('all');
  const [libraryQuery, setLibraryQuery] = useState('');
  const [libraryPapers, setLibraryPapers] = useState<LibraryPaper[]>([]);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryError, setLibraryError] = useState<string | null>(null);

  const [localPdf, setLocalPdf] = useState<{
    paper: Paper;
    buffer: ArrayBuffer;
  } | null>(null);
  const [localPdfError, setLocalPdfError] = useState<string | null>(null);

  const feedRequestId = useRef(0);
  const feedSourceRef = useRef<Source | null>(null);
  const searchRequestId = useRef(0);
  const libraryRequestId = useRef(0);
  const summaryRequestId = useRef(0);
  const summaryTaskIdRef = useRef<string | null>(null);
  const summaryCacheRef = useRef(new Map<string, Summary>());
  const activeModelKeyRef = useRef('');
  const copyTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const feedLoadingRef = useRef(false);
  const feedSentinelRef = useRef<HTMLDivElement | null>(null);
  const lastFeedKey = useRef('');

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
    if (view !== 'library') return;
    const timer = window.setTimeout(() => {
      void loadLibrary(libraryFilter, libraryQuery);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [view, libraryFilter, libraryQuery, loadLibrary]);

  const cancelSummaryTask = useCallback(() => {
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
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  // 启动时确认 IPC 链路
  useEffect(() => {
    if (!isTauri()) {
      setConn('error');
      setConnMsg('未在 Tauri 中运行 —— 请用 pnpm app:dev 启动');
      return;
    }
    health()
      .then((msg) => {
        setConn('ok');
        setConnMsg(msg);
      })
      .catch((e: unknown) => {
        setConn('error');
        setConnMsg(String(e));
      });

    getLlmSettings()
      .then((loaded) => {
        const active = loaded.providers.find(
          (provider) => provider.id === loaded.active_id,
        );
        setActiveProviderName(active?.name ?? null);
        activeModelKeyRef.current = active
          ? `${active.id}:${active.model}`
          : '';
      })
      .catch(() => {
        // The settings panel retries when opened.
      });
  }, []);

  const activeInterests = useMemo(
    () => (selectedInterest === null ? interests : [selectedInterest]),
    [selectedInterest, interests],
  );

  const fetchFeedPage = useCallback(
    async (channelInterests: string[], offset: number, replace: boolean) => {
      if (channelInterests.length === 0) {
        feedLoadingRef.current = false;
        feedSourceRef.current = null;
        setFeedSource(null);
        setFeedUpdatedAt(null);
        setFeedLoading(false);
        setFeedPapers([]);
        setFeedOffset(0);
        setFeedHasMore(false);
        setFeedError(null);
        return;
      }

      if (!replace && feedLoadingRef.current) return;

      const requestId = ++feedRequestId.current;
      if (replace) {
        feedSourceRef.current = null;
        setFeedSource(null);
      }
      feedLoadingRef.current = true;
      setFeedLoading(true);
      setFeedError(null);

      try {
        const page = await browseFeed(
          channelInterests,
          offset,
          FEED_PAGE_SIZE,
          replace ? null : feedSourceRef.current,
        );
        if (requestId !== feedRequestId.current) return;

        const nextSource = page.source ?? feedSourceRef.current;
        feedSourceRef.current = nextSource;
        setFeedSource(nextSource);
        setFeedUpdatedAt(
          new Date().toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          }),
        );
        setFeedPapers((current) =>
          mergeUniquePapers(replace ? [] : current, page.papers),
        );
        syncStates(page.papers);
        setFeedOffset(offset + FEED_PAGE_SIZE);
        setFeedHasMore(page.has_more);
      } catch (e: unknown) {
        if (requestId !== feedRequestId.current) return;
        setFeedError(ipcErrorMessage(e));
        if (replace) {
          setFeedPapers([]);
          setFeedOffset(0);
          setFeedHasMore(false);
        }
      } finally {
        if (requestId === feedRequestId.current) {
          feedLoadingRef.current = false;
          setFeedLoading(false);
        }
      }
    },
    [syncStates],
  );

  const feedKey = `${view}|${
    selectedInterest ?? `all:${JSON.stringify(interests)}`
  }`;

  useEffect(() => {
    if (view !== 'feed') return;
    if (lastFeedKey.current === feedKey) return;
    lastFeedKey.current = feedKey;

    feedRequestId.current += 1;
    feedSourceRef.current = null;
    cancelSummaryTask();
    setFeedPapers([]);
    setFeedOffset(0);
    setFeedHasMore(true);
    setFeedError(null);
    setError(null);
    setSelected(null);
    setSummary(null);
    setSummaryStream('');
    setSummaryError(null);
    setReaderOpen(false);

    void fetchFeedPage(activeInterests, 0, true);
  }, [view, feedKey, activeInterests, fetchFeedPage, cancelSummaryTask]);

  const loadMore = useCallback(() => {
    if (view !== 'feed' || feedLoading || !feedHasMore) return;
    void fetchFeedPage(activeInterests, feedOffset, false);
  }, [view, feedLoading, feedHasMore, activeInterests, feedOffset, fetchFeedPage]);

  useEffect(() => {
    if (view !== 'feed') return;

    const sentinel = feedSentinelRef.current;
    if (!sentinel) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          loadMore();
        }
      },
      { rootMargin: '240px' },
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [view, loadMore, feedPapers.length]);

  const addInterest = useCallback(() => {
    const value = interestDraft.trim();
    if (!value) return;

    if (
      interests.some((interest) => interest.toLowerCase() === value.toLowerCase())
    ) {
      setInterestDraft('');
      return;
    }
    if (interests.length >= MAX_INTERESTS) return;

    const next = [...interests, value];
    setInterests(next);
    saveInterests(next);
    setInterestDraft('');
    setSelectedInterest(value);
    setView('feed');
  }, [interestDraft, interests]);

  const removeInterest = useCallback(
    (interest: string) => {
      const next = interests.filter((item) => item !== interest);
      setInterests(next);
      saveInterests(next);
      if (selectedInterest === interest) setSelectedInterest(null);
    },
    [interests, selectedInterest],
  );

  const runSearch = useCallback(
    async (limit = SEARCH_PAGE_STEP, preserveSelection = false) => {
      const q = (preserveSelection && submittedQuery ? submittedQuery : query).trim();
      if (!q || searchBusy) return;
      const reqId = ++searchRequestId.current;
      if (!preserveSelection) {
        cancelSummaryTask();
        setSelected(null);
        setSummary(null);
        setSummaryStream('');
        setSummaryError(null);
        setReaderOpen(false);
      }
      setSearchBusy(true);
      setError(null);
      setSubmittedQuery(q);
      setSearchLimit(limit);
      if (!preserveSelection) {
        setEffectiveQuery(null);
      }
      try {
        const response = await searchPapers(q, limit);
        if (reqId !== searchRequestId.current) return;
        setPapers(response.papers);
        syncStates(response.papers);
        setEffectiveQuery(response.query);
      } catch (e: unknown) {
        if (reqId !== searchRequestId.current) return;
        setError(ipcErrorMessage(e));
        if (!preserveSelection) setPapers([]);
      } finally {
        if (reqId === searchRequestId.current) setSearchBusy(false);
      }
    },
    [query, submittedQuery, searchBusy, cancelSummaryTask, syncStates],
  );

  const open = useCallback(
    async (paper: Paper, forceRefresh = false) => {
      cancelSummaryTask();
      setSelected(paper);
      setReaderOpen(false);
      setSummaryError(null);
      setSummaryStream('');

      // Automatically record opened papers as read in the local library.
      if (isTauri()) {
        setPaperStates((current) => ({
          ...current,
          [paper.id]: {
            is_saved: current[paper.id]?.is_saved ?? false,
            is_read: true,
          },
        }));
        void setPaperRead(paper, true).catch(() => {});
      }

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
          // Proceed to generate a fresh summary if cache lookup fails.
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
        if (requestId === summaryRequestId.current) setSummaryBusy(false);
      }
    },
    [cancelSummaryTask],
  );

  const handleToggleSave = useCallback(
    async (paper: Paper) => {
      if (!isTauri()) return;
      try {
        const nextSaved = await toggleSavePaper(paper);
        setPaperStates((current) => ({
          ...current,
          [paper.id]: {
            is_saved: nextSaved,
            is_read: current[paper.id]?.is_read ?? false,
          },
        }));
        if (view === 'library') {
          void loadLibrary(libraryFilter, libraryQuery);
        }
      } catch {
        // Ignore transient store errors.
      }
    },
    [view, libraryFilter, libraryQuery, loadLibrary],
  );

  const handleToggleRead = useCallback(
    async (paper: Paper) => {
      if (!isTauri()) return;
      const nextRead = !(paperStates[paper.id]?.is_read ?? false);
      try {
        await setPaperRead(paper, nextRead);
        setPaperStates((current) => ({
          ...current,
          [paper.id]: {
            is_saved: current[paper.id]?.is_saved ?? false,
            is_read: nextRead,
          },
        }));
        if (view === 'library') {
          void loadLibrary(libraryFilter, libraryQuery);
        }
      } catch {
        // Ignore transient store errors.
      }
    },
    [paperStates, view, libraryFilter, libraryQuery, loadLibrary],
  );

  const handleLocalPdfChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;

      setLocalPdfError(null);
      if (file.size > MAX_LOCAL_PDF_BYTES) {
        setLocalPdfError('本地 PDF 超过 32 MiB 上限，无法打开。');
        return;
      }

      try {
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        if (!looksLikePdfBytes(bytes)) {
          setLocalPdfError('所选文件不是有效的 PDF 文件。');
          return;
        }

        const title = file.name.replace(/\.pdf$/i, '') || '本地 PDF';
        const paper: Paper = {
          id: localPdfId(file.name, bytes),
          title,
          authors: [],
          abstract_text: '',
          categories: ['本地文件'],
          published: new Date(file.lastModified || Date.now()).toISOString(),
          pdf_url: '',
          source: 'local',
          venue: null,
        };

        setLocalPdf({ paper, buffer });
        setReaderInitialTab('chat');
      } catch (e: unknown) {
        setLocalPdfError(ipcErrorMessage(e));
      }
    },
    [],
  );

  const copyDetailText = useCallback(
    async (kind: 'link' | 'bibtex', text: string) => {
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        setCopiedAction(kind);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedAction(null);
        }, 1500);
      } catch {
        // Clipboard access may be unavailable; ignore silently.
      }
    },
    [],
  );

  const renderCard = (paper: Paper) => {
    const state = paperStates[paper.id];
    const isRead = state?.is_read === true;
    const isSaved = state?.is_saved === true;

    return (
      <button
        key={paper.id}
        className={`mb-1.5 block w-full rounded-[10px] border px-3.5 py-3 text-left text-inherit transition-colors hover:bg-bg-hover ${
          selected?.id === paper.id
            ? 'border-accent bg-bg-hover'
            : 'border-transparent'
        }`}
        onClick={() => void open(paper)}
      >
        <div className="mb-1 flex items-start justify-between gap-2">
          <h3
            className={`m-0 text-sm font-semibold leading-snug ${
              isRead ? 'text-fg-dim' : 'text-fg'
            }`}
          >
            {paper.title}
          </h3>
          {isSaved && (
            <span
              className="shrink-0 text-xs text-accent"
              title="已收藏"
              aria-label="已收藏"
            >
              ★
            </span>
          )}
        </div>
        <p className="m-0 text-xs text-fg-dim">
          {paper.authors.slice(0, 3).join(', ')}
          {paper.authors.length > 3 && ' 等'}
          {' · '}
          <span title={paper.published.slice(0, 10)}>
            {formatRelativeDate(paper.published)}
          </span>
          {' · '}
          {paper.source}
          {isRead && ' · 已读'}
        </p>
        <p className="mt-1.5 line-clamp-2 text-[12.5px] leading-relaxed text-fg-dim">
          {paper.abstract_text}
        </p>
        {paper.categories.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {paper.categories.slice(0, 3).map((category) => (
              <span
                key={category}
                className="rounded-full border border-border px-[7px] py-px text-[10.5px] text-fg-dim"
              >
                {category}
              </span>
            ))}
          </div>
        )}
      </button>
    );
  };

  const visibleFeedPapers = useMemo(
    () =>
      unreadOnly
        ? feedPapers.filter((paper) => !paperStates[paper.id]?.is_read)
        : feedPapers,
    [unreadOnly, feedPapers, paperStates],
  );

  const hasOverlay =
    settingsOpen || Boolean(readerOpen && selected) || Boolean(localPdf);

  return (
    <div className="flex h-full flex-col">
      <div
        className="flex min-h-0 flex-1 flex-col"
        inert={hasOverlay}
        aria-hidden={hasOverlay || undefined}
      >
      <header
        data-tauri-drag-region
        className="flex items-center justify-between gap-3 border-b border-border bg-bg-raised px-4 py-2.5 [-webkit-app-region:drag]"
      >
        <span className="font-semibold tracking-[0.2px]">PaperFlow</span>
        <div className="flex items-center gap-3 [-webkit-app-region:no-drag]">
          <span
            className={`text-xs ${
              conn === 'ok'
                ? 'text-ok'
                : conn === 'error'
                  ? 'text-danger'
                  : 'text-fg-dim'
            }`}
          >
            {connMsg || '检查中…'}
          </span>
          <button
            className="max-w-40 truncate rounded-full border border-border px-2.5 py-1 text-[11.5px] text-fg-dim hover:border-accent hover:text-accent"
            onClick={() => setSettingsOpen(true)}
            title="当前模型服务"
          >
            {activeProviderName || '未配置模型'}
          </button>
          <button
            className="rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:bg-bg-hover hover:text-fg"
            onClick={() => setSettingsOpen(true)}
          >
            设置
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <aside className="flex w-50 flex-none flex-col gap-3 overflow-y-auto border-r border-border bg-bg-raised px-2.5 py-3 max-[960px]:w-44">
          <nav className="flex flex-col gap-0.5">
            <button
              className={`flex w-full items-center gap-2 overflow-hidden rounded-lg border px-2.5 py-2 text-left text-[13px] transition-colors ${
                view === 'feed'
                  ? 'border-accent bg-bg-hover font-medium text-fg'
                  : 'border-transparent text-fg-dim hover:bg-bg-hover hover:text-fg'
              }`}
              onClick={() => setView('feed')}
            >
              <span className="w-4 text-center opacity-80">▤</span>
              推荐
            </button>
            <button
              className={`flex w-full items-center gap-2 overflow-hidden rounded-lg border px-2.5 py-2 text-left text-[13px] transition-colors ${
                view === 'search'
                  ? 'border-accent bg-bg-hover font-medium text-fg'
                  : 'border-transparent text-fg-dim hover:bg-bg-hover hover:text-fg'
              }`}
              onClick={() => setView('search')}
            >
              <span className="w-4 text-center opacity-80">⌕</span>
              搜索
            </button>
            <button
              className={`flex w-full items-center gap-2 overflow-hidden rounded-lg border px-2.5 py-2 text-left text-[13px] transition-colors ${
                view === 'library'
                  ? 'border-accent bg-bg-hover font-medium text-fg'
                  : 'border-transparent text-fg-dim hover:bg-bg-hover hover:text-fg'
              }`}
              onClick={() => setView('library')}
            >
              <span className="w-4 text-center opacity-80">★</span>
              论文库
            </button>
          </nav>

          <div className="flex flex-col gap-0.5">
            <div className="px-2.5 pb-1.5 pt-1 text-[11px] uppercase tracking-[0.6px] text-fg-dim">
              兴趣
            </div>
            <button
              className={`flex w-full items-center gap-2 overflow-hidden rounded-lg border px-2.5 py-2 text-left text-[13px] transition-colors ${
                view === 'feed' && selectedInterest === null
                  ? 'border-accent bg-bg-hover font-medium text-fg'
                  : 'border-transparent text-fg-dim hover:bg-bg-hover hover:text-fg'
              }`}
              onClick={() => {
                setView('feed');
                setSelectedInterest(null);
              }}
            >
              <span className="w-4 text-center opacity-80">✦</span>
              全部兴趣
              <span className="ml-auto text-[11px] text-fg-dim">
                {interests.length}
              </span>
            </button>

            {interests.map((interest) => (
              <div key={interest} className="group flex items-center gap-0.5">
                <button
                  className={`min-w-0 flex-1 truncate rounded-lg border px-2.5 py-2 text-left text-[12.5px] ${
                    view === 'feed' && selectedInterest === interest
                      ? 'border-transparent bg-bg-hover text-accent'
                      : 'border-transparent text-fg-dim hover:bg-bg-hover hover:text-fg'
                  }`}
                  onClick={() => {
                    setView('feed');
                    setSelectedInterest(interest);
                  }}
                  title={interest}
                >
                  {interest}
                </button>
                <button
                  className="h-[22px] w-[22px] flex-none rounded-md text-[13px] text-fg-dim opacity-0 transition-opacity hover:bg-[rgba(255,122,122,0.12)] hover:text-danger focus-visible:opacity-100 group-hover:opacity-100"
                  onClick={() => removeInterest(interest)}
                  aria-label={`删除兴趣 ${interest}`}
                >
                  ×
                </button>
              </div>
            ))}

            <form
              className="mt-1.5 flex gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                addInterest();
              }}
            >
              <input
                className="min-w-0 flex-1 rounded-md border border-border bg-bg px-2 py-1.5 text-xs text-fg outline-none focus:border-accent"
                value={interestDraft}
                onChange={(e) => setInterestDraft(e.target.value)}
                placeholder="添加英文兴趣…"
                spellCheck={false}
                maxLength={80}
              />
              <button
                type="submit"
                className="w-7 flex-none rounded-md border border-border text-fg-dim hover:border-accent hover:text-accent disabled:opacity-40"
                disabled={!interestDraft.trim() || interests.length >= MAX_INTERESTS}
              >
                ＋
              </button>
            </form>
            {interests.length >= MAX_INTERESTS && (
              <p className="mx-2.5 mt-0.5 text-[11px] text-fg-dim">
                最多 {MAX_INTERESTS} 个兴趣
              </p>
            )}
          </div>

          <div className="mt-auto space-y-1 border-t border-border pt-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,application/pdf"
              className="hidden"
              onChange={(event) => void handleLocalPdfChange(event)}
            />
            <button
              className="flex w-full items-center gap-2 overflow-hidden rounded-lg border border-transparent px-2.5 py-2 text-left text-[13px] text-fg-dim hover:bg-bg-hover hover:text-fg"
              onClick={() => fileInputRef.current?.click()}
            >
              <span className="w-4 text-center opacity-80">⇪</span>
              打开本地 PDF
            </button>
            {localPdfError && (
              <p className="mx-2 my-0 text-[11px] text-danger">
                {localPdfError}
              </p>
            )}
            <button
              className="flex w-full items-center gap-2 overflow-hidden rounded-lg border border-transparent px-2.5 py-2 text-left text-[13px] text-fg-dim hover:bg-bg-hover hover:text-fg"
              onClick={() => setSettingsOpen(true)}
            >
              <span className="w-4 text-center opacity-80">⚙</span>
              设置
            </button>
          </div>
        </aside>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {view === 'search' ? (
            <div className="flex gap-2 border-b border-border px-4 py-3">
              <input
                className="flex-1 rounded-lg border border-border bg-bg-raised px-3 py-2 text-fg outline-none focus:border-accent"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    void runSearch();
                  }
                }}
                placeholder="搜索论文…（例如：diffusion models）"
                spellCheck={false}
              />
              <button
                className="rounded-lg border border-accent bg-accent px-4 py-2 font-medium text-white disabled:opacity-45"
                onClick={() => void runSearch()}
                disabled={searchBusy || !query.trim()}
              >
                {searchBusy ? '查询中' : '搜索'}
              </button>
            </div>
          ) : view === 'library' ? (
            <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
              <div className="flex items-center gap-1.5">
                {(['all', 'saved', 'read'] as LibraryFilter[]).map((tab) => (
                  <button
                    key={tab}
                    className={`rounded-md border px-2.5 py-1 text-xs ${
                      libraryFilter === tab
                        ? 'border-accent bg-bg-hover font-medium text-fg'
                        : 'border-border text-fg-dim hover:border-accent hover:text-accent'
                    }`}
                    onClick={() => setLibraryFilter(tab)}
                  >
                    {tab === 'all' ? '全部' : tab === 'saved' ? '收藏' : '已读'}
                  </button>
                ))}
              </div>
              <input
                className="min-w-[180px] max-w-[320px] flex-1 rounded-md border border-border bg-bg-raised px-2.5 py-1.5 text-xs text-fg outline-none focus:border-accent"
                value={libraryQuery}
                onChange={(event) => setLibraryQuery(event.target.value)}
                placeholder="全文检索本地论文库…"
                spellCheck={false}
              />
            </header>
          ) : (
            <header className="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
              <div>
                <h2 className="m-0 text-base">
                  {selectedInterest ?? '全部兴趣'}
                </h2>
                <p className="m-0 mt-0.5 text-xs text-fg-dim">
                  {activeInterests.length === 0
                    ? '先在左侧添加兴趣'
                    : `按最新发表排序 · ${activeInterests.length} 个兴趣${
                        feedSource ? ` · ${feedSource}` : ''
                      }${feedUpdatedAt ? ` · 更新于 ${feedUpdatedAt}` : ''}`}
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  className={`rounded-md border px-2.5 py-1 text-xs ${
                    unreadOnly
                      ? 'border-accent text-accent'
                      : 'border-border text-fg-dim hover:border-accent hover:text-accent'
                  }`}
                  onClick={() => setUnreadOnly((value) => !value)}
                  aria-pressed={unreadOnly}
                >
                  仅看未读
                </button>
                <button
                  className="rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
                  onClick={() => void fetchFeedPage(activeInterests, 0, true)}
                  disabled={feedLoading || activeInterests.length === 0}
                >
                  刷新
                </button>
              </div>
            </header>
          )}

          {view === 'search' &&
            submittedQuery &&
            effectiveQuery &&
            effectiveQuery !== submittedQuery && (
              <p className="mx-4 mt-2 text-xs text-fg-dim">
                已按英文关键词搜索：
                <strong className="font-medium text-accent">{effectiveQuery}</strong>
              </p>
            )}
          {view === 'search' &&
            submittedQuery &&
            effectiveQuery &&
            effectiveQuery === submittedQuery &&
            containsCjk(effectiveQuery) && (
              <p className="mx-4 mt-2 text-xs text-fg-dim">
                未配置 LLM，已按中文原文检索，结果可能较少。
              </p>
            )}

          {view === 'search' && error && (
            <div className="mx-4 mb-2 rounded-lg border border-danger px-3.5 py-2.5 text-[13px] text-danger">
              {error}
            </div>
          )}

          <main className="grid min-h-0 flex-1 grid-cols-[minmax(280px,40%)_1fr] max-[960px]:grid-cols-[minmax(260px,46%)_1fr]">
            <section className="overflow-y-auto border-r border-border p-2">
              {view === 'search' ? (
                <>
                  {papers.length === 0 && !searchBusy && (
                    <p className="px-4 py-6 text-[13px] text-fg-dim">
                      还没有结果。输入关键词回车。
                    </p>
                  )}
                  {papers.map(renderCard)}
                  {papers.length >= searchLimit &&
                    searchLimit < SEARCH_MAX_LIMIT && (
                      <button
                        className="my-2 block w-[calc(100%-16px)] rounded-lg border border-dashed border-border p-2 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
                        onClick={() =>
                          void runSearch(
                            Math.min(
                              SEARCH_MAX_LIMIT,
                              searchLimit + SEARCH_PAGE_STEP,
                            ),
                            true,
                          )
                        }
                        disabled={searchBusy}
                      >
                        {searchBusy ? '加载中…' : '加载更多结果'}
                      </button>
                    )}
                </>
              ) : view === 'library' ? (
                <>
                  {libraryError && (
                    <div className="mx-2 mb-2 rounded-lg border border-danger px-3 py-2 text-[12.5px] text-danger">
                      {libraryError}
                    </div>
                  )}
                  {libraryLoading && libraryPapers.length === 0 && (
                    <p className="px-4 py-6 text-[13px] text-fg-dim">
                      正在加载论文库…
                    </p>
                  )}
                  {!libraryLoading &&
                    !libraryError &&
                    libraryPapers.length === 0 && (
                      <p className="px-4 py-6 text-[13px] text-fg-dim">
                        {libraryQuery.trim()
                          ? '本地论文库中没有匹配的论文。'
                          : '还没有记录。点击论文阅读或收藏后会自动归档到这里。'}
                      </p>
                    )}
                  {libraryPapers.map((entry) => renderCard(entry.paper))}
                </>
              ) : (
                <>
                  {feedError && (
                    <div className="mx-2 mb-2 flex items-center justify-between gap-2 rounded-lg border border-danger px-3 py-2 text-[12.5px] text-danger">
                      <span>{feedError}</span>
                      <button
                        className="rounded-md border border-danger px-3 py-1 text-xs text-danger hover:bg-[rgba(255,122,122,0.12)]"
                        onClick={() =>
                          void fetchFeedPage(
                            activeInterests,
                            feedOffset,
                            feedPapers.length === 0,
                          )
                        }
                      >
                        重试
                      </button>
                    </div>
                  )}

                  {visibleFeedPapers.length === 0 && !feedLoading && !feedError && (
                    <p className="px-4 py-6 text-[13px] text-fg-dim">
                      {activeInterests.length === 0
                        ? '还没有兴趣。在左侧添加一个主题。'
                        : unreadOnly && feedPapers.length > 0
                          ? '当前已加载的论文均已阅读，可点击下方加载更多。'
                          : '最近没有匹配的论文。'}
                    </p>
                  )}
                  {feedPapers.length === 0 && feedLoading && (
                    <p className="px-4 py-6 text-[13px] text-fg-dim">
                      正在加载推荐…
                    </p>
                  )}

                  {visibleFeedPapers.map(renderCard)}

                  <div ref={feedSentinelRef} className="h-px" />

                  {feedLoading && feedPapers.length > 0 && (
                    <p className="px-4 py-6 text-[13px] text-fg-dim">
                      加载更多…
                    </p>
                  )}
                  {!feedLoading && feedHasMore && feedPapers.length > 0 && (
                    <button
                      className="my-2 block w-[calc(100%-16px)] rounded-lg border border-dashed border-border p-2 text-fg-dim hover:border-accent hover:text-accent"
                      onClick={loadMore}
                    >
                      加载更多
                    </button>
                  )}
                  {!feedHasMore && feedPapers.length > 0 && (
                    <p className="p-3 text-center text-xs text-fg-dim">
                      没有更多了
                    </p>
                  )}
                </>
              )}
            </section>

            <section className="overflow-y-auto px-6 py-5 max-[960px]:p-4">
              {!selected && (
                <p className="px-4 py-6 text-[13px] text-fg-dim">
                  选一篇论文查看分析。
                </p>
              )}
              {selected && (
                <>
                  <h2 className="mb-1.5 text-xl leading-snug">
                    {selected.title}
                  </h2>
                  <p className="m-0 text-xs text-fg-dim">
                    {selected.authors.join(', ')}
                    {selected.venue && ` · ${selected.venue}`}
                    {` · 来源 ${selected.source}`}
                  </p>
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {selected.categories.map((c) => (
                      <span
                        key={c}
                        className="rounded-full border border-border px-2 py-0.5 text-[11.5px] text-fg-dim"
                      >
                        {c}
                      </span>
                    ))}
                  </div>

                  <div className="mt-3 flex flex-wrap gap-2">
                    <button
                      className="rounded-lg border border-accent bg-accent px-[18px] py-2 text-white disabled:opacity-45"
                      onClick={() => {
                        setReaderInitialTab('chat');
                        setReaderOpen(true);
                      }}
                      disabled={!selected.pdf_url}
                    >
                      开始阅读
                    </button>
                    <button
                      className="rounded-lg border border-border px-[18px] py-2 text-fg-dim hover:border-accent hover:text-accent"
                      onClick={() => {
                        setReaderInitialTab('review');
                        setReaderOpen(true);
                      }}
                    >
                      审稿视角
                    </button>
                    <button
                      className={`rounded-lg border px-3 py-2 text-xs ${
                        paperStates[selected.id]?.is_saved
                          ? 'border-accent text-accent'
                          : 'border-border text-fg-dim hover:border-accent hover:text-accent'
                      }`}
                      onClick={() => void handleToggleSave(selected)}
                    >
                      {paperStates[selected.id]?.is_saved ? '已收藏 ★' : '收藏'}
                    </button>
                    <button
                      className="rounded-lg border border-border px-3 py-2 text-xs text-fg-dim hover:border-accent hover:text-accent"
                      onClick={() => void handleToggleRead(selected)}
                    >
                      {paperStates[selected.id]?.is_read
                        ? '标记未读'
                        : '标记已读'}
                    </button>
                    {paperPrimaryUrl(selected) && (
                      <button
                        className="rounded-lg border border-border px-3 py-2 text-xs text-fg-dim hover:border-accent hover:text-accent"
                        onClick={() =>
                          void copyDetailText('link', paperPrimaryUrl(selected))
                        }
                      >
                        {copiedAction === 'link' ? '已复制链接' : '复制链接'}
                      </button>
                    )}
                    <button
                      className="rounded-lg border border-border px-3 py-2 text-xs text-fg-dim hover:border-accent hover:text-accent"
                      onClick={() =>
                        void copyDetailText('bibtex', formatBibtex(selected))
                      }
                    >
                      {copiedAction === 'bibtex' ? '已复制 BibTeX' : '复制 BibTeX'}
                    </button>
                  </div>
                  {!selected.pdf_url && (
                    <p className="m-0 text-xs text-fg-dim">
                      该论文没有可用的 PDF 链接。
                    </p>
                  )}

                  <h4 className="mb-2 mt-5 text-xs font-semibold uppercase tracking-[0.6px] text-fg-dim">
                    摘要
                  </h4>
                  <p className="mb-2.5 whitespace-pre-wrap">
                    {selected.abstract_text}
                  </p>

                  <div className="mb-2 mt-5 flex items-center justify-between gap-2">
                    <h4 className="m-0 text-xs font-semibold uppercase tracking-[0.6px] text-fg-dim">
                      LLM 分析
                    </h4>
                    {summaryBusy ? (
                      <button
                        className="rounded-md border border-danger px-2.5 py-0.5 text-[11px] text-danger hover:bg-[rgba(255,122,122,0.12)]"
                        onClick={cancelSummaryTask}
                      >
                        停止
                      </button>
                    ) : (
                      summary && (
                        <button
                          className="rounded-md border border-border px-2.5 py-0.5 text-[11px] text-fg-dim hover:border-accent hover:text-accent"
                          onClick={() => void open(selected, true)}
                        >
                          重新分析
                        </button>
                      )
                    )}
                  </div>
                  {summaryBusy && !summaryStream && (
                    <p className="px-4 py-6 text-[13px] text-fg-dim">
                      分析中…
                    </p>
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
                          onClick={() => setSettingsOpen(true)}
                        >
                          去设置
                        </button>
                        <button
                          className="rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
                          onClick={() => void open(selected, true)}
                        >
                          重试
                        </button>
                      </div>
                    </div>
                  )}
                  {summary && (
                    <>
                      <p className="mb-2.5 whitespace-pre-wrap">
                        {summary.short}
                      </p>
                      <p className="mb-2.5 whitespace-pre-wrap">
                        {summary.detailed}
                      </p>
                      <ul className="m-0 pl-5">
                        {summary.key_points.map((k, i) => (
                          <li key={i} className="mb-1">
                            {k}
                          </li>
                        ))}
                      </ul>
                      <p className="m-0 text-xs text-fg-dim">
                        模型 {summary.model} · prompt {summary.prompt_version}
                      </p>
                    </>
                  )}
                </>
              )}
            </section>
          </main>
        </div>
      </div>
      </div>

      <SettingsPanel
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onSaved={(savedSettings: LlmSettingsView) => {
          const active = savedSettings.providers.find(
            (provider) => provider.id === savedSettings.active_id,
          );
          setActiveProviderName(active?.name ?? null);
          const nextKey = active ? `${active.id}:${active.model}` : '';
          if (nextKey !== activeModelKeyRef.current) {
            activeModelKeyRef.current = nextKey;
            summaryCacheRef.current.clear();
          }
          if (selected && summaryError) {
            void open(selected, true);
          }
        }}
      />

      {readerOpen && selected && (
        <ReaderView
          key={`${selected.id}-${readerInitialTab}`}
          paper={selected}
          initialTab={readerInitialTab}
          summary={summary}
          summaryStream={summaryStream}
          summaryBusy={summaryBusy}
          summaryError={summaryError}
          onRetrySummary={() => void open(selected, true)}
          onClose={() => setReaderOpen(false)}
        />
      )}

      {localPdf && (
        <ReaderView
          key={localPdf.paper.id}
          paper={localPdf.paper}
          initialTab={readerInitialTab}
          initialPdfBuffer={localPdf.buffer}
          summary={null}
          summaryStream=""
          summaryBusy={false}
          summaryError={null}
          onRetrySummary={() => {}}
          onClose={() => setLocalPdf(null)}
        />
      )}
    </div>
  );
}
