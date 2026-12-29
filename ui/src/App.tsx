import {
  useCallback,
  useEffect,
  useMemo,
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
import { useLibrary } from './hooks/useLibrary';
import { usePaperSummary } from './hooks/usePaperSummary';
import { ipcErrorMessage } from './lib/ipcError';
import {
  MAX_LOCAL_PDF_BYTES,
  containsCjk,
  localPdfId,
  looksLikePdfBytes,
} from './lib/papers';
import type { LibraryFilter, LlmSettingsView, Paper } from './types';

type Conn = 'checking' | 'ok' | 'error';

export default function App() {
  const [conn, setConn] = useState<Conn>('checking');
  const [connMsg, setConnMsg] = useState('');

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [activeProviderName, setActiveProviderName] = useState<string | null>(
    null,
  );

  const [view, setView] = useState<AppView>('feed');
  const [readerOpen, setReaderOpen] = useState(false);
  const [readerInitialTab, setReaderInitialTab] = useState<AiPanelTab>('chat');

  const [localPdf, setLocalPdf] = useState<{
    paper: Paper;
    buffer: ArrayBuffer;
  } | null>(null);
  const [localPdfError, setLocalPdfError] = useState<string | null>(null);

  const library = useLibrary(view === 'library');

  const handlePaperOpened = useCallback(
    (paper: Paper) => {
      setReaderOpen(false);
      library.markReadOptimistic(paper);
    },
    [library.markReadOptimistic],
  );

  const summaryState = usePaperSummary(handlePaperOpened);

  const handleResetSelection = useCallback(() => {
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
                  placeholder="搜索论文…（例如：diffusion models）"
                  spellCheck={false}
                />
                <button
                  className="rounded-lg border border-accent bg-accent px-4 py-2 font-medium text-white disabled:opacity-45"
                  onClick={() => void feed.runSearch()}
                  disabled={feed.searchBusy || !feed.query.trim()}
                >
                  {feed.searchBusy ? '查询中' : '搜索'}
                </button>
              </div>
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
                      {tab === 'all' ? '全部' : tab === 'saved' ? '收藏' : '已读'}
                    </button>
                  ))}
                </div>
                <input
                  className="min-w-[180px] max-w-[320px] flex-1 rounded-md border border-border bg-bg-raised px-2.5 py-1.5 text-xs text-fg outline-none focus:border-accent"
                  value={library.libraryQuery}
                  onChange={(event) =>
                    library.setLibraryQuery(event.target.value)
                  }
                  placeholder="全文检索本地论文库…"
                  spellCheck={false}
                />
              </header>
            ) : (
              <header className="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
                <div>
                  <h2 className="m-0 text-base">
                    {feed.selectedInterest ?? '全部兴趣'}
                  </h2>
                  <p className="m-0 mt-0.5 text-xs text-fg-dim">
                    {feed.activeInterests.length === 0
                      ? '先在左侧添加兴趣'
                      : `按最新发表排序 · ${feed.activeInterests.length} 个兴趣${
                          feed.feedSource ? ` · ${feed.feedSource}` : ''
                        }${
                          feed.feedUpdatedAt
                            ? ` · 更新于 ${feed.feedUpdatedAt}`
                            : ''
                        }`}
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
                    仅看未读
                  </button>
                  <button
                    className="rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45"
                    onClick={() =>
                      void feed.fetchFeedPage(feed.activeInterests, 0, true)
                    }
                    disabled={feed.feedLoading || feed.activeInterests.length === 0}
                  >
                    刷新
                  </button>
                </div>
              </header>
            )}

            {view === 'search' &&
              feed.submittedQuery &&
              feed.effectiveQuery &&
              feed.effectiveQuery !== feed.submittedQuery && (
                <p className="mx-4 mt-2 text-xs text-fg-dim">
                  已按英文关键词搜索：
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
                  未配置 LLM，已按中文原文检索，结果可能较少。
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
                        还没有结果。输入关键词回车。
                      </p>
                    )}
                    {feed.searchResults.map((paper) => (
                      <PaperCard
                        key={paper.id}
                        paper={paper}
                        selected={summaryState.selected?.id === paper.id}
                        flags={library.paperStates[paper.id]}
                        onSelect={(item) => void summaryState.openPaper(item)}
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
                          {feed.searchBusy ? '加载中…' : '加载更多结果'}
                        </button>
                      )}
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
                          正在加载论文库…
                        </p>
                      )}
                    {!library.libraryLoading &&
                      !library.libraryError &&
                      library.libraryPapers.length === 0 && (
                        <p className="px-4 py-6 text-[13px] text-fg-dim">
                          {library.libraryQuery.trim()
                            ? '本地论文库中没有匹配的论文。'
                            : '还没有记录。点击论文阅读或收藏后会自动归档到这里。'}
                        </p>
                      )}
                    {library.libraryPapers.map((entry) => (
                      <PaperCard
                        key={entry.paper.id}
                        paper={entry.paper}
                        selected={summaryState.selected?.id === entry.paper.id}
                        flags={library.paperStates[entry.paper.id]}
                        onSelect={(item) => void summaryState.openPaper(item)}
                      />
                    ))}
                  </>
                ) : (
                  <>
                    {feed.feedError && (
                      <div className="mx-2 mb-2 flex items-center justify-between gap-2 rounded-lg border border-danger px-3 py-2 text-[12.5px] text-danger">
                        <span>{feed.feedError}</span>
                        <button
                          className="rounded-md border border-danger px-3 py-1 text-xs text-danger hover:bg-[rgba(255,122,122,0.12)]"
                          onClick={() =>
                            void feed.fetchFeedPage(
                              feed.activeInterests,
                              feed.feedOffset,
                              feed.feedPapers.length === 0,
                            )
                          }
                        >
                          重试
                        </button>
                      </div>
                    )}

                    {visibleFeedPapers.length === 0 &&
                      !feed.feedLoading &&
                      !feed.feedError && (
                        <p className="px-4 py-6 text-[13px] text-fg-dim">
                          {feed.activeInterests.length === 0
                            ? '还没有兴趣。在左侧添加一个主题。'
                            : feed.unreadOnly && feed.feedPapers.length > 0
                              ? '当前已加载的论文均已阅读，可点击下方加载更多。'
                              : '最近没有匹配的论文。'}
                        </p>
                      )}
                    {feed.feedPapers.length === 0 && feed.feedLoading && (
                      <p className="px-4 py-6 text-[13px] text-fg-dim">
                        正在加载推荐…
                      </p>
                    )}

                    {visibleFeedPapers.map((paper) => (
                      <PaperCard
                        key={paper.id}
                        paper={paper}
                        selected={summaryState.selected?.id === paper.id}
                        flags={library.paperStates[paper.id]}
                        onSelect={(item) => void summaryState.openPaper(item)}
                      />
                    ))}

                    <div ref={feed.feedSentinelRef} className="h-px" />

                    {feed.feedLoading && feed.feedPapers.length > 0 && (
                      <p className="px-4 py-6 text-[13px] text-fg-dim">
                        加载更多…
                      </p>
                    )}
                    {!feed.feedLoading &&
                      feed.feedHasMore &&
                      feed.feedPapers.length > 0 && (
                        <button
                          className="my-2 block w-[calc(100%-16px)] rounded-lg border border-dashed border-border p-2 text-fg-dim hover:border-accent hover:text-accent"
                          onClick={feed.loadMore}
                        >
                          加载更多
                        </button>
                      )}
                    {!feed.feedHasMore && feed.feedPapers.length > 0 && (
                      <p className="p-3 text-center text-xs text-fg-dim">
                        没有更多了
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
                onOpenReader={(tab) => {
                  setReaderInitialTab(tab);
                  setReaderOpen(true);
                }}
                onToggleSave={(paper) => void library.toggleSave(paper)}
                onToggleRead={(paper) => void library.toggleRead(paper)}
                onCancelSummary={summaryState.cancelSummary}
                onRetrySummary={(paper) =>
                  void summaryState.openPaper(paper, true)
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
            void summaryState.openPaper(summaryState.selected, true);
          }
        }}
      />

      {readerOpen && summaryState.selected && (
        <ReaderView
          key={`${summaryState.selected.id}-${readerInitialTab}`}
          paper={summaryState.selected}
          initialTab={readerInitialTab}
          summary={summaryState.summary}
          summaryStream={summaryState.summaryStream}
          summaryBusy={summaryState.summaryBusy}
          summaryError={summaryState.summaryError}
          onRetrySummary={() =>
            summaryState.selected &&
            void summaryState.openPaper(summaryState.selected, true)
          }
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
