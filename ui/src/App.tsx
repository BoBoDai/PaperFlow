import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';

import { getLlmSettings, health, isTauri } from './api/ipc';
import type { AiPanelTab } from './components/AiPanel';
import PaperCard from './components/PaperCard';
import PaperDetailPanel from './components/PaperDetailPanel';
import ReaderView from './components/ReaderView';
import SettingsPanel from './components/SettingsPanel';
import Sidebar from './components/Sidebar';
import {
  SEARCH_MAX_LIMIT,
  SEARCH_PAGE_STEP,
  useFeed,
  type AppView,
} from './hooks/useFeed';
import { useI18n } from './hooks/useI18n';
import { useLibrary } from './hooks/useLibrary';
import { usePaperSummary } from './hooks/usePaperSummary';
import { useTheme } from './hooks/useTheme';
import { useTrending } from './hooks/useTrending';
import { formatHealthMessage } from './lib/i18n';
import { ipcErrorMessage } from './lib/ipcError';
import type { ThemeMode } from './lib/theme';
import {
  MAX_LOCAL_PDF_BYTES,
  containsCjk,
  localPdfId,
  looksLikePdfBytes,
} from './lib/papers';
import type {
  LibraryFilter,
  LlmSettingsView,
  Paper,
  TrendingPeriod,
  TrendingSource,
} from './types';

type Conn = 'checking' | 'ok' | 'error';

const THEME_ICON: Record<ThemeMode, string> = {
  system: '◐',
  light: '☀',
  dark: '☾',
  paper: '◫',
};

export default function App() {
  const { locale, t } = useI18n();
  const { theme, cycle: cycleThemeMode } = useTheme();
  const [conn, setConn] = useState<Conn>('checking');
  const [connMsg, setConnMsg] = useState('');

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [activeProviderName, setActiveProviderName] = useState<string | null>(
    null,
  );

  const [view, setView] = useState<AppView>('feed');
  const [readerOpen, setReaderOpen] = useState(false);
  const [readerInitialTab, setReaderInitialTab] = useState<AiPanelTab>('chat');
  const [readerInitialPage, setReaderInitialPage] = useState<number | null>(
    null,
  );
  const [paperTrail, setPaperTrail] = useState<Paper[]>([]);
  const paperTrailRef = useRef<Paper[]>([]);
  paperTrailRef.current = paperTrail;

  const [localPdf, setLocalPdf] = useState<{
    paper: Paper;
    buffer: ArrayBuffer;
  } | null>(null);
  const [localPdfError, setLocalPdfError] = useState<string | null>(null);

  const library = useLibrary(view === 'library');
  const trending = useTrending(view === 'trending', library.syncStates);

  const handlePaperOpened = useCallback(
    (paper: Paper) => {
      setReaderOpen(false);
      library.markReadOptimistic(paper);
    },
    [library.markReadOptimistic],
  );

  const summaryState = usePaperSummary(locale, handlePaperOpened);

  const openListPaper = useCallback(
    (paper: Paper) => {
      setPaperTrail([]);
      void summaryState.openPaper(paper);
    },
    [summaryState.openPaper],
  );

  const openRelatedPaper = useCallback(
    (related: Paper) => {
      const current = summaryState.selected;
      if (current && current.id !== related.id) {
        setPaperTrail((trail) => [...trail.slice(-9), current]);
      }
      library.syncStates([related]);
      void summaryState.openPaper(related);
    },
    [summaryState.selected, summaryState.openPaper, library.syncStates],
  );

  const goBackPaper = useCallback(() => {
    const trail = paperTrailRef.current;
    if (trail.length === 0) return;
    const previous = trail[trail.length - 1];
    setPaperTrail(trail.slice(0, -1));
    if (previous) {
      void summaryState.openPaper(previous);
    }
  }, [summaryState.openPaper]);

  const handleRemoveFromLibrary = useCallback(
    async (paper: Paper) => {
      const removed = await library.removePaper(paper.id);
      if (removed && summaryState.selected?.id === paper.id) {
        if (view === 'library' || paper.source === 'local') {
          summaryState.resetSelection();
        }
      }
    },
    [library.removePaper, summaryState.selected, summaryState.resetSelection, view],
  );

  const handleResetSelection = useCallback(() => {
    setPaperTrail([]);
    summaryState.resetSelection();
    setReaderOpen(false);
  }, [summaryState.resetSelection]);

  const switchToFeed = useCallback(() => setView('feed'), []);

  const feed = useFeed({
    view,
    onSwitchToFeed: switchToFeed,
    syncStates: library.syncStates,
    onResetSelection: handleResetSelection,
  });

  // Verify Tauri IPC connectivity and load active provider metadata on boot.
  useEffect(() => {
    if (!isTauri()) {
      setConn('error');
      setConnMsg('');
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
        summaryState.setActiveModelKey(
          active ? `${active.id}:${active.model}` : '',
        );
      })
      .catch(() => {
        // The settings panel retries when opened.
      });
  }, [summaryState.setActiveModelKey]);

  const handleLocalPdfChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;

      setLocalPdfError(null);
      if (file.size > MAX_LOCAL_PDF_BYTES) {
        setLocalPdfError(t.localPdfTooLarge);
        return;
      }

      try {
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        if (!looksLikePdfBytes(bytes)) {
          setLocalPdfError(t.localPdfInvalid);
          return;
        }

        const title = file.name.replace(/\.pdf$/i, '') || t.localPdfFallbackTitle;
        const paper: Paper = {
          id: localPdfId(file.name, bytes),
          title,
          authors: [],
          abstract_text: '',
          categories: [t.localPdfCategory],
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
    [t],
  );

  const visibleFeedPapers = useMemo(
    () =>
      feed.unreadOnly
        ? feed.feedPapers.filter(
            (paper) => !library.paperStates[paper.id]?.is_read,
          )
        : feed.feedPapers,
    [feed.unreadOnly, feed.feedPapers, library.paperStates],
  );

  const hasOverlay =
    settingsOpen ||
    Boolean(readerOpen && summaryState.selected) ||
    Boolean(localPdf);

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
              {conn === 'ok'
                ? formatHealthMessage(connMsg, locale)
                : conn === 'error'
                  ? connMsg || t.notInTauri
                  : t.checking}
            </span>
            <button
              className="max-w-40 truncate rounded-full border border-border px-2.5 py-1 text-[11.5px] text-fg-dim hover:border-accent hover:text-accent"
              onClick={() => setSettingsOpen(true)}
              title={t.currentModelTooltip}
            >
              {activeProviderName || t.unconfiguredModel}
            </button>
            <button
              className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent"
              onClick={cycleThemeMode}
              title={t.switchThemeTooltip(t.themeModeLabel(theme))}
              aria-label={t.switchThemeTooltip(t.themeModeLabel(theme))}
            >
              <span aria-hidden="true">{THEME_ICON[theme]}</span>
              <span>{t.themeModeLabel(theme)}</span>
            </button>
            <button
              className="rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:bg-bg-hover hover:text-fg"
              onClick={() => setSettingsOpen(true)}
            >
              {t.settings}
            </button>
          </div>
        </header>

        <div className="flex min-h-0 flex-1">
          <Sidebar
            view={view}
            onSelectView={setView}
            interests={feed.interests}
            interestDraft={feed.interestDraft}
            onInterestDraftChange={feed.setInterestDraft}
            selectedInterest={feed.selectedInterest}
            onSelectInterest={feed.setSelectedInterest}
            onAddInterest={feed.addInterest}
            onRemoveInterest={feed.removeInterest}
            onLocalPdfChange={(event) => void handleLocalPdfChange(event)}
            localPdfError={localPdfError}
            onOpenSettings={() => setSettingsOpen(true)}
          />

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {view === 'search' ? (
              <div className="flex gap-2 border-b border-border px-4 py-3">
                <input
                  className="flex-1 rounded-lg border border-border bg-bg-raised px-3 py-2 text-fg outline-none focus:border-accent"
                  value={feed.query}
                  onChange={(e) => feed.setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      void feed.runSearch();
                    }
                  }}
                  placeholder={t.searchPlaceholder}
                  spellCheck={false}
                />
                <button
                  className="rounded-lg border border-accent bg-accent px-4 py-2 font-medium text-accent-fg disabled:opacity-45"
                  onClick={() => void feed.runSearch()}
                  disabled={feed.searchBusy || !feed.query.trim()}
                >
                  {feed.searchBusy ? t.searching : t.searchAction}
                </button>
              </div>
            ) : view === 'trending' ? (
              <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center gap-1">
                    {(['day', 'week', 'month'] as TrendingPeriod[]).map(
                      (period) => (
                        <button
                          key={period}
                          className={`rounded-md border px-2.5 py-1 text-xs ${
                            trending.period === period
                              ? 'border-accent bg-bg-hover font-medium text-fg'
                              : 'border-border text-fg-dim hover:border-accent hover:text-accent'
                          }`}
                          onClick={() => trending.setPeriod(period)}
                        >
                          {t.trendingPeriodLabel(period)}
                        </button>
                      ),
                    )}
                  </div>
                  <div className="flex items-center gap-1">
                    {(
                      ['hugging_face', 'open_alex'] as TrendingSource[]
                    ).map((source) => (
                      <button
                        key={source}
                        className={`rounded-md border px-2.5 py-1 text-xs ${
                          trending.source === source
                            ? 'border-accent text-accent'
                            : 'border-border text-fg-dim hover:border-accent hover:text-accent'
                        }`}
                        onClick={() => trending.setSource(source)}
                      >
                        {t.trendingSourceLabel(source)}
                      </button>
                    ))}
                  </div>
                  {!trending.loading && trending.items.length > 0 && (
                    <span className="text-xs text-fg-dim">
                      {t.trendingSubtitle(
                        trending.items.length,
                        trending.windowLabel,
                      )}
                    </span>
                  )}
                </div>
                <button
                  className="rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
                  onClick={trending.refresh}
                  disabled={trending.loading}
                >
                  {t.refresh}
                </button>
              </header>
            ) : view === 'library' ? (
              <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
                <div className="flex items-center gap-1.5">
                  {(['all', 'saved', 'read'] as LibraryFilter[]).map((tab) => (
                    <button
                      key={tab}
                      className={`rounded-md border px-2.5 py-1 text-xs ${
                        library.libraryFilter === tab
                          ? 'border-accent bg-bg-hover font-medium text-fg'
                          : 'border-border text-fg-dim hover:border-accent hover:text-accent'
                      }`}
                      onClick={() => library.setLibraryFilter(tab)}
                    >
                      {t.libraryFilterLabel(tab)}
                    </button>
                  ))}
                </div>
                <input
                  className="min-w-[180px] max-w-[320px] flex-1 rounded-md border border-border bg-bg-raised px-2.5 py-1.5 text-xs text-fg outline-none focus:border-accent"
                  value={library.libraryQuery}
                  onChange={(event) =>
                    library.setLibraryQuery(event.target.value)
                  }
                  placeholder={t.librarySearchPlaceholder}
                  spellCheck={false}
                />
              </header>
            ) : (
              <header className="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
                <div>
                  <h2 className="m-0 text-base">
                    {feed.selectedInterest ?? t.allInterests}
                  </h2>
                  <p className="m-0 mt-0.5 text-xs text-fg-dim">
                    {feed.activeInterests.length === 0
                      ? t.feedNoInterestsHint
                      : t.feedSubtitle(
                          feed.activeInterests.length,
                          feed.feedSource,
                          feed.feedUpdatedAt,
                        )}
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    className={`rounded-md border px-2.5 py-1 text-xs ${
                      feed.unreadOnly
                        ? 'border-accent text-accent'
                        : 'border-border text-fg-dim hover:border-accent hover:text-accent'
                    }`}
                    onClick={() => feed.setUnreadOnly((value) => !value)}
                    aria-pressed={feed.unreadOnly}
                  >
                    {t.unreadOnly}
                  </button>
                  <button
                    className="rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
                    onClick={() =>
                      void feed.fetchFeedPage(feed.activeInterests, 0, true)
                    }
                    disabled={feed.feedLoading || feed.activeInterests.length === 0}
                  >
                    {t.refresh}
                  </button>
                </div>
              </header>
            )}

            {view === 'search' &&
              feed.submittedQuery &&
              feed.effectiveQuery &&
              feed.effectiveQuery !== feed.submittedQuery && (
                <p className="mx-4 mt-2 text-xs text-fg-dim">
                  {t.translatedQueryPrefix}
                  <strong className="font-medium text-accent">
                    {feed.effectiveQuery}
                  </strong>
                </p>
              )}
            {view === 'search' &&
              feed.submittedQuery &&
              feed.effectiveQuery &&
              feed.effectiveQuery === feed.submittedQuery &&
              containsCjk(feed.effectiveQuery) && (
                <p className="mx-4 mt-2 text-xs text-fg-dim">
                  {t.cjkWithoutLlmHint}
                </p>
              )}

            {view === 'search' && feed.searchError && (
              <div className="mx-4 mb-2 rounded-lg border border-danger px-3.5 py-2.5 text-[13px] text-danger">
                {feed.searchError}
              </div>
            )}

            <main className="grid min-h-0 flex-1 grid-cols-[minmax(280px,40%)_1fr] max-[960px]:grid-cols-[minmax(260px,46%)_1fr]">
              <section className="overflow-y-auto border-r border-border p-2">
                {view === 'search' ? (
                  <>
                    {feed.searchResults.length === 0 && !feed.searchBusy && (
                      <p className="px-4 py-6 text-[13px] text-fg-dim">
                        {t.searchEmpty}
                      </p>
                    )}
                    {feed.searchResults.map((paper) => (
                      <PaperCard
                        key={paper.id}
                        paper={paper}
                        selected={summaryState.selected?.id === paper.id}
                        flags={library.paperStates[paper.id]}
                        onSelect={openListPaper}
                      />
                    ))}
                    {feed.searchResults.length >= feed.searchLimit &&
                      feed.searchLimit < SEARCH_MAX_LIMIT && (
                        <button
                          className="my-2 block w-[calc(100%-16px)] rounded-lg border border-dashed border-border p-2 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
                          onClick={() =>
                            void feed.runSearch(
                              Math.min(
                                SEARCH_MAX_LIMIT,
                                feed.searchLimit + SEARCH_PAGE_STEP,
                              ),
                              true,
                            )
                          }
                          disabled={feed.searchBusy}
                        >
                          {feed.searchBusy ? t.loadingMore : t.loadMoreResults}
                        </button>
                      )}
                  </>
                ) : view === 'trending' ? (
                  <>
                    {trending.error && (
                      <div className="mx-2 mb-2 flex items-center justify-between gap-2 rounded-lg border border-danger px-3 py-2 text-[12.5px] text-danger">
                        <span>{trending.error}</span>
                        <button
                          className="rounded-md border border-danger px-3 py-1 text-xs text-danger hover:bg-danger/12"
                          onClick={trending.refresh}
                        >
                          {t.retry}
                        </button>
                      </div>
                    )}
                    {trending.loading && trending.items.length === 0 && (
                      <p className="px-4 py-6 text-[13px] text-fg-dim">
                        {t.trendingLoading}
                      </p>
                    )}
                    {!trending.loading &&
                      !trending.error &&
                      trending.items.length === 0 && (
                        <p className="px-4 py-6 text-[13px] text-fg-dim">
                          {t.trendingEmpty}
                        </p>
                      )}
                    {trending.items.map((item, index) => (
                      <PaperCard
                        key={item.paper.id}
                        paper={item.paper}
                        selected={summaryState.selected?.id === item.paper.id}
                        flags={library.paperStates[item.paper.id]}
                        trending={{
                          rank: index + 1,
                          upvotes: item.upvotes,
                          githubStars: item.github_stars,
                          citedByCount: item.cited_by_count,
                          highlight: item.highlight,
                        }}
                        onSelect={openListPaper}
                      />
                    ))}
                  </>
                ) : view === 'library' ? (
                  <>
                    {library.libraryError && (
                      <div className="mx-2 mb-2 rounded-lg border border-danger px-3 py-2 text-[12.5px] text-danger">
                        {library.libraryError}
                      </div>
                    )}
                    {library.libraryLoading &&
                      library.libraryPapers.length === 0 && (
                        <p className="px-4 py-6 text-[13px] text-fg-dim">
                          {t.libraryLoading}
                        </p>
                      )}
                    {!library.libraryLoading &&
                      !library.libraryError &&
                      library.libraryPapers.length === 0 && (
                        <p className="px-4 py-6 text-[13px] text-fg-dim">
                          {library.libraryQuery.trim()
                            ? t.libraryEmptyMatch
                            : t.libraryEmptyDefault}
                        </p>
                      )}
                    {library.libraryPapers.map((entry) => (
                      <PaperCard
                        key={entry.paper.id}
                        paper={entry.paper}
                        selected={summaryState.selected?.id === entry.paper.id}
                        flags={library.paperStates[entry.paper.id]}
                        onSelect={openListPaper}
                      />
                    ))}
                  </>
                ) : (
                  <>
                    {feed.feedError && (
                      <div className="mx-2 mb-2 flex items-center justify-between gap-2 rounded-lg border border-danger px-3 py-2 text-[12.5px] text-danger">
                        <span>{feed.feedError}</span>
                        <button
                          className="rounded-md border border-danger px-3 py-1 text-xs text-danger hover:bg-danger/12"
                          onClick={() =>
                            void feed.fetchFeedPage(
                              feed.activeInterests,
                              feed.feedOffset,
                              feed.feedPapers.length === 0,
                            )
                          }
                        >
                          {t.retry}
                        </button>
                      </div>
                    )}

                    {visibleFeedPapers.length === 0 &&
                      !feed.feedLoading &&
                      !feed.feedError && (
                        <p className="px-4 py-6 text-[13px] text-fg-dim">
                          {feed.activeInterests.length === 0
                            ? t.feedEmptyNoInterests
                            : feed.unreadOnly && feed.feedPapers.length > 0
                              ? t.feedEmptyAllRead
                              : t.feedEmptyNoMatches}
                        </p>
                      )}
                    {feed.feedPapers.length === 0 && feed.feedLoading && (
                      <p className="px-4 py-6 text-[13px] text-fg-dim">
                        {t.feedLoading}
                      </p>
                    )}

                    {visibleFeedPapers.map((paper) => (
                      <PaperCard
                        key={paper.id}
                        paper={paper}
                        selected={summaryState.selected?.id === paper.id}
                        flags={library.paperStates[paper.id]}
                        onSelect={openListPaper}
                      />
                    ))}

                    <div ref={feed.feedSentinelRef} className="h-px" />

                    {feed.feedLoading && feed.feedPapers.length > 0 && (
                      <p className="px-4 py-6 text-[13px] text-fg-dim">
                        {t.loadingMore}
                      </p>
                    )}
                    {!feed.feedLoading &&
                      feed.feedHasMore &&
                      feed.feedPapers.length > 0 && (
                        <button
                          className="my-2 block w-[calc(100%-16px)] rounded-lg border border-dashed border-border p-2 text-fg-dim hover:border-accent hover:text-accent"
                          onClick={feed.loadMore}
                        >
                          {t.loadMore}
                        </button>
                      )}
                    {!feed.feedHasMore && feed.feedPapers.length > 0 && (
                      <p className="p-3 text-center text-xs text-fg-dim">
                        {t.noMoreItems}
                      </p>
                    )}
                  </>
                )}
              </section>

              <PaperDetailPanel
                paper={summaryState.selected}
                flags={
                  summaryState.selected
                    ? library.paperStates[summaryState.selected.id]
                    : undefined
                }
                summary={summaryState.summary}
                summaryBusy={summaryState.summaryBusy}
                summaryStream={summaryState.summaryStream}
                summaryError={summaryState.summaryError}
                canGoBack={paperTrail.length > 0}
                onGoBack={goBackPaper}
                onSelectRelatedPaper={openRelatedPaper}
                onOpenReader={(tab, page) => {
                  setReaderInitialTab(tab);
                  setReaderInitialPage(page ?? null);
                  setReaderOpen(true);
                }}
                onToggleSave={(paper) => void library.toggleSave(paper)}
                onToggleRead={(paper) => void library.toggleRead(paper)}
                onRemoveFromLibrary={
                  summaryState.selected &&
                  (view === 'library' ||
                    summaryState.selected.source === 'local' ||
                    library.paperStates[summaryState.selected.id]?.is_saved ||
                    library.paperStates[summaryState.selected.id]?.is_read)
                    ? (paper) => void handleRemoveFromLibrary(paper)
                    : undefined
                }
                onCancelSummary={summaryState.cancelSummary}
                onRetrySummary={(paper) =>
                  void summaryState.retrySummary(paper)
                }
                onOpenSettings={() => setSettingsOpen(true)}
              />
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
          summaryState.setActiveModelKey(
            active ? `${active.id}:${active.model}` : '',
          );
          if (summaryState.selected && summaryState.summaryError) {
            void summaryState.retrySummary(summaryState.selected);
          }
        }}
      />

      {readerOpen && summaryState.selected && (
        <ReaderView
          key={`${summaryState.selected.id}-${readerInitialTab}-${readerInitialPage ?? 'saved'}`}
          paper={summaryState.selected}
          initialTab={readerInitialTab}
          initialPage={readerInitialPage}
          summary={summaryState.summary}
          summaryStream={summaryState.summaryStream}
          summaryBusy={summaryState.summaryBusy}
          summaryError={summaryState.summaryError}
          onRetrySummary={() =>
            summaryState.selected &&
            void summaryState.retrySummary(summaryState.selected)
          }
          onProgressSaved={library.recordLastPage}
          onClose={() => {
            setReaderOpen(false);
            setReaderInitialPage(null);
          }}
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
          onProgressSaved={library.recordLastPage}
          onClose={() => setLocalPdf(null)}
        />
      )}
    </div>
  );
}
