import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { browseFeed, searchPapers } from '../api/ipc';
import { ipcErrorMessage } from '../lib/ipcError';
import {
  MAX_INTERESTS,
  loadInterests,
  mergeUniquePapers,
  saveInterests,
} from '../lib/papers';
import type { Paper, Source } from '../types';

export type AppView = 'feed' | 'trending' | 'search' | 'library';

export const FEED_PAGE_SIZE = 12;
export const SEARCH_PAGE_STEP = 15;
export const SEARCH_MAX_LIMIT = 50;

interface UseFeedOptions {
  view: AppView;
  onSwitchToFeed: () => void;
  syncStates: (papers: Paper[]) => void;
  onResetSelection: () => void;
}

export function useFeed({
  view,
  onSwitchToFeed,
  syncStates,
  onResetSelection,
}: UseFeedOptions) {
  const [interests, setInterests] = useState<string[]>(() => loadInterests());
  const [interestDraft, setInterestDraft] = useState('');
  const [selectedInterest, setSelectedInterest] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [submittedQuery, setSubmittedQuery] = useState<string | null>(null);
  const [effectiveQuery, setEffectiveQuery] = useState<string | null>(null);
  const [searchLimit, setSearchLimit] = useState(SEARCH_PAGE_STEP);
  const [searchResults, setSearchResults] = useState<Paper[]>([]);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [feedPapers, setFeedPapers] = useState<Paper[]>([]);
  const [feedOffset, setFeedOffset] = useState(0);
  const [feedHasMore, setFeedHasMore] = useState(true);
  const [feedLoading, setFeedLoading] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [feedSource, setFeedSource] = useState<Source | null>(null);
  const [feedUpdatedAt, setFeedUpdatedAt] = useState<string | null>(null);
  const [unreadOnly, setUnreadOnly] = useState(false);

  const feedRequestId = useRef(0);
  const feedSourceRef = useRef<Source | null>(null);
  const searchRequestId = useRef(0);
  const feedLoadingRef = useRef(false);
  const feedSentinelRef = useRef<HTMLDivElement | null>(null);
  const lastFeedKey = useRef('');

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
    onResetSelection();
    setFeedPapers([]);
    setFeedOffset(0);
    setFeedHasMore(true);
    setFeedError(null);
    setSearchError(null);

    void fetchFeedPage(activeInterests, 0, true);
  }, [view, feedKey, activeInterests, fetchFeedPage, onResetSelection]);

  const loadMore = useCallback(() => {
    if (view !== 'feed' || feedLoading || !feedHasMore || feedError) return;
    void fetchFeedPage(activeInterests, feedOffset, false);
  }, [
    view,
    feedLoading,
    feedHasMore,
    feedError,
    activeInterests,
    feedOffset,
    fetchFeedPage,
  ]);

  const loadMoreRef = useRef(loadMore);
  loadMoreRef.current = loadMore;

  useEffect(() => {
    if (view !== 'feed') return;
    const sentinel = feedSentinelRef.current;
    if (!sentinel) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          loadMoreRef.current();
        }
      },
      { rootMargin: '240px' },
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [view, feedPapers.length]);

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
    onSwitchToFeed();
  }, [interestDraft, interests, onSwitchToFeed]);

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
      const q = (
        preserveSelection && submittedQuery ? submittedQuery : query
      ).trim();
      if (!q || searchBusy) return;
      const reqId = ++searchRequestId.current;
      if (!preserveSelection) {
        onResetSelection();
      }
      setSearchBusy(true);
      setSearchError(null);
      setSubmittedQuery(q);
      if (!preserveSelection) {
        setSearchLimit(limit);
        setEffectiveQuery(null);
      }
      try {
        const response = await searchPapers(q, limit);
        if (reqId !== searchRequestId.current) return;
        setSearchLimit(limit);
        setSearchResults(response.papers);
        syncStates(response.papers);
        setEffectiveQuery(response.query);
      } catch (e: unknown) {
        if (reqId !== searchRequestId.current) return;
        setSearchError(ipcErrorMessage(e));
        if (!preserveSelection) setSearchResults([]);
      } finally {
        if (reqId === searchRequestId.current) setSearchBusy(false);
      }
    },
    [query, submittedQuery, searchBusy, onResetSelection, syncStates],
  );

  return {
    interests,
    interestDraft,
    setInterestDraft,
    selectedInterest,
    setSelectedInterest,
    activeInterests,
    addInterest,
    removeInterest,
    query,
    setQuery,
    submittedQuery,
    effectiveQuery,
    searchLimit,
    searchResults,
    searchBusy,
    searchError,
    runSearch,
    feedPapers,
    feedOffset,
    feedHasMore,
    feedLoading,
    feedError,
    feedSource,
    feedUpdatedAt,
    unreadOnly,
    setUnreadOnly,
    feedSentinelRef,
    fetchFeedPage,
    loadMore,
  };
}
