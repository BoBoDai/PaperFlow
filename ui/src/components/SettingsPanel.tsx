import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';

import {
  fetchLlmModels,
  getLlmProviderCatalog,
  getLlmSettings,
  saveLlmSettings,
  setAcademicDirect,
  testLlmConnection,
} from '../api/ipc';
import { formatLlmError, ipcErrorMessage } from '../lib/ipcError';
import { reorderList } from '../lib/list';
import type {
  ConnectionTestResult,
  LlmCompat,
  LlmProbeInput,
  LlmProviderView,
  LlmSettingsInput,
  LlmSettingsView,
  MaxTokensField,
  ProviderProfileId,
  ProviderProfileInfo,
  ThinkingFormat,
  ThinkingMode,
} from '../types';

interface SettingsPanelProps {
  open: boolean;
  onClose: () => void;
  onSaved: (settings: LlmSettingsView) => void;
}

const inputClass =
  'w-full rounded-md border border-border bg-bg px-2.5 py-[7px] text-fg outline-none focus:border-accent';
const selectClass =
  'rounded-md border border-border bg-bg px-2 py-1 text-xs text-fg outline-none focus:border-accent';
const ghostButtonClass =
  'rounded-md border border-border px-3 py-1 text-xs text-fg-dim hover:border-accent hover:text-accent disabled:opacity-45';
const fieldClass = 'block';

type SettingsPage = 'providers' | 'network';

function SettingsCard({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section className="rounded-xl border border-border bg-bg p-4">
      <h3 className="m-0 text-[13px] font-medium">{title}</h3>
      {description && (
        <p className="mb-3 mt-1 text-[11px] leading-relaxed text-fg-dim">
          {description}
        </p>
      )}
      <div className="flex flex-col gap-3">{children}</div>
    </section>
  );
}
const fieldLabelClass = 'mb-1 block text-xs text-fg-dim';

interface ProbeState {
  status: 'idle' | 'loading' | 'ok' | 'error';
  result?: ConnectionTestResult;
  error?: string;
}

function newProviderId(): string {
  return `provider-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function isCliProvider(provider: ProviderProfileId): boolean {
  return (
    provider === 'claude_cli' ||
    provider === 'codex_cli' ||
    provider === 'gemini_cli'
  );
}

function thinkingModeLabel(mode: ThinkingMode): string {
  switch (mode) {
    case 'disabled':
      return '禁用';
    case 'adaptive':
      return '自适应';
    default:
      return '默认（不发送）';
  }
}

export default function SettingsPanel({
  open,
  onClose,
  onSaved,
}: SettingsPanelProps) {
  const [settings, setSettings] = useState<LlmSettingsView | null>(null);
  const [catalog, setCatalog] = useState<ProviderProfileInfo[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [page, setPage] = useState<SettingsPage>('providers');

  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [clearKeys, setClearKeys] = useState<Record<string, boolean>>({});
  const [keyVisible, setKeyVisible] = useState(false);

  const [modelsByProvider, setModelsByProvider] = useState<
    Record<string, string[]>
  >({});
  const [modelsLoading, setModelsLoading] = useState<Record<string, boolean>>({});
  const [modelErrors, setModelErrors] = useState<Record<string, string>>({});
  const [probes, setProbes] = useState<Record<string, ProbeState>>({});

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [networkBusy, setNetworkBusy] = useState(false);
  const [networkError, setNetworkError] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);

  const modelRequests = useRef<Record<string, number>>({});
  const probeRequests = useRef<Record<string, number>>({});
  const providerListRef = useRef<HTMLDivElement | null>(null);
  const suppressClickRef = useRef(false);
  const dragStateRef = useRef<{
    id: string;
    fromIndex: number;
    startY: number;
    active: boolean;
    dropIndex: number;
  } | null>(null);

  useEffect(() => {
    // Invalidate in-flight probe/model requests whenever the dialog opens or closes.
    for (const id of Object.keys(modelRequests.current)) {
      modelRequests.current[id] = (modelRequests.current[id] ?? 0) + 1;
    }
    for (const id of Object.keys(probeRequests.current)) {
      probeRequests.current[id] = (probeRequests.current[id] ?? 0) + 1;
    }

    if (!open) {
      // Drop sensitive key drafts and plaintext visibility immediately on close.
      setKeyDrafts({});
      setClearKeys({});
      setKeyVisible(false);
      return;
    }

    let cancelled = false;
    setBusy(true);
    setError(null);
    setSaved(false);
    setPage('providers');
    setKeyVisible(false);

    Promise.all([getLlmSettings(), getLlmProviderCatalog()])
      .then(([loaded, providerCatalog]) => {
        if (cancelled) return;
        setSettings(loaded);
        setCatalog(providerCatalog);
        setSelectedId(loaded.active_id || loaded.providers[0]?.id || null);
        setKeyDrafts({});
        setClearKeys({});
        setModelsByProvider({});
        setModelsLoading({});
        setModelErrors({});
        setProbes({});
      })
      .catch((loadError: unknown) => {
        if (!cancelled) setError(ipcErrorMessage(loadError));
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    setKeyVisible(false);
  }, [selectedId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) {
      dragStateRef.current = null;
      setDraggingId(null);
      setDropIndex(null);
      return;
    }

    const computeDropIndex = (clientY: number, count: number): number => {
      const container = providerListRef.current;
      if (!container) return count;
      const rows = Array.from(
        container.querySelectorAll<HTMLElement>('[data-provider-row]'),
      );
      for (let i = 0; i < rows.length; i += 1) {
        const rect = rows[i]?.getBoundingClientRect();
        if (rect && clientY < rect.top + rect.height / 2) {
          return i;
        }
      }
      return rows.length;
    };

    const onPointerMove = (event: PointerEvent) => {
      const state = dragStateRef.current;
      if (!state) return;

      if (!state.active) {
        if (Math.abs(event.clientY - state.startY) < 5) return;
        state.active = true;
        setDraggingId(state.id);
      }

      event.preventDefault();
      const nextIndex = computeDropIndex(
        event.clientY,
        settings?.providers.length ?? 0,
      );
      state.dropIndex = nextIndex;
      setDropIndex(nextIndex);
    };

    const finishDrag = (commit: boolean) => {
      const state = dragStateRef.current;
      if (!state) return;
      dragStateRef.current = null;

      if (state.active) {
        suppressClickRef.current = true;
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);

        if (commit) {
          const from = state.fromIndex;
          const insertAt = state.dropIndex;
          setSettings((current) => {
            if (!current) return current;
            const reordered = reorderList(current.providers, from, insertAt);
            const changed = reordered.some(
              (item, idx) => item.id !== current.providers[idx]?.id,
            );
            if (!changed) return current;
            setSaved(false);
            return { ...current, providers: reordered };
          });
        }
      }

      setDraggingId(null);
      setDropIndex(null);
    };

    const onPointerUp = () => finishDrag(true);
    const onPointerCancel = () => finishDrag(false);

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
    };
  }, [open, settings?.providers.length]);

  const startProviderDrag = (
    event: ReactPointerEvent<HTMLElement>,
    providerId: string,
    index: number,
  ) => {
    if (event.button !== 0 || (settings?.providers.length ?? 0) <= 1) return;
    dragStateRef.current = {
      id: providerId,
      fromIndex: index,
      startY: event.clientY,
      active: false,
      dropIndex: index,
    };
  };

  const updateAcademicDirect = async (direct: boolean) => {
    if (networkBusy) return;

    setNetworkBusy(true);
    setNetworkError(null);

    try {
      await setAcademicDirect(direct);
      setSettings((current) =>
        current ? { ...current, academic_direct: direct } : current,
      );
    } catch (networkFailure: unknown) {
      setNetworkError(ipcErrorMessage(networkFailure));
    } finally {
      setNetworkBusy(false);
    }
  };

  const selected =
    settings?.providers.find((provider) => provider.id === selectedId) ?? null;
  const selectedProfile =
    catalog.find((profile) => profile.id === selected?.provider) ?? null;
  const selectedIndex =
    settings?.providers.findIndex((provider) => provider.id === selectedId) ?? 0;

  const updateProvider = useCallback(
    (updater: (provider: LlmProviderView) => LlmProviderView) => {
      setSettings((current) =>
        current
          ? {
              ...current,
              providers: current.providers.map((provider) =>
                provider.id === selectedId ? updater(provider) : provider,
              ),
            }
          : current,
      );
      setSaved(false);
    },
    [selectedId],
  );

  const clearProbe = useCallback(
    (providerId: string) => {
      setProbes((current) => {
        const next = { ...current };
        delete next[providerId];
        return next;
      });
    },
    [],
  );

  const updateField = (
    field: 'name' | 'base_url' | 'model',
    value: string,
  ) => {
    if (!selected) return;
    updateProvider((provider) => ({ ...provider, [field]: value }));

    if (field === 'base_url') {
      setModelsByProvider((current) => {
        const next = { ...current };
        delete next[selected.id];
        return next;
      });
      setModelErrors((current) => {
        const next = { ...current };
        delete next[selected.id];
        return next;
      });
      clearProbe(selected.id);
    }

    if (field === 'model') {
      clearProbe(selected.id);
    }
  };

  const updateCompat = (key: keyof LlmCompat, value: unknown) => {
    if (!selected) return;
    updateProvider((provider) => ({
      ...provider,
      compat: { ...provider.compat, [key]: value },
    }));
    clearProbe(selected.id);
  };

  const applyProfile = (profileId: ProviderProfileId) => {
    const profile = catalog.find((item) => item.id === profileId);
    if (!profile || !selected) return;

    const targetIsCli = isCliProvider(profile.id);
    const prevIsCli = isCliProvider(selected.provider);

    updateProvider((provider) => ({
      ...provider,
      provider: profile.id,
      name: profile.id === 'custom' ? provider.name : profile.label,
      base_url:
        profile.default_base_url || (prevIsCli ? '' : provider.base_url),
      model: targetIsCli
        ? ''
        : profile.default_model || (prevIsCli ? '' : provider.model),
      compat: {},
    }));

    setModelsByProvider((current) => {
      const next = { ...current };
      delete next[selected.id];
      return next;
    });
    setModelErrors((current) => {
      const next = { ...current };
      delete next[selected.id];
      return next;
    });
    clearProbe(selected.id);
  };

  const addProvider = () => {
    if (!settings) return;

    const provider: LlmProviderView = {
      id: newProviderId(),
      name: '新服务商',
      base_url: '',
      model: '',
      provider: 'custom',
      compat: {},
      has_api_key: false,
    };

    setSettings({
      ...settings,
      providers: [...settings.providers, provider],
    });
    setSelectedId(provider.id);
    setSaved(false);
  };

  const removeProvider = (id: string) => {
    if (!settings || settings.providers.length <= 1) return;

    const providers = settings.providers.filter((provider) => provider.id !== id);
    const nextProvider = providers[0];
    if (!nextProvider) return;

    const activeId =
      settings.active_id === id ? nextProvider.id : settings.active_id;

    setSettings({ ...settings, providers, active_id: activeId });
    setSelectedId(nextProvider.id);
    setSaved(false);
  };

  const setActive = () => {
    if (!settings || !selected) return;
    setSettings({ ...settings, active_id: selected.id });
    setSaved(false);
  };

  const setKeyDraft = (id: string, value: string) => {
    setKeyDrafts((current) => ({ ...current, [id]: value }));
    if (value) {
      setClearKeys((current) => ({ ...current, [id]: false }));
    }
    setSaved(false);
  };

  const toggleClearKey = (id: string) => {
    setClearKeys((current) => ({ ...current, [id]: !current[id] }));
    setKeyDrafts((current) => ({ ...current, [id]: '' }));
    setSaved(false);
  };

  const buildProbeInput = (provider: LlmProviderView): LlmProbeInput => {
    const draftKey = (keyDrafts[provider.id] ?? '').trim();
    const wantsClear = clearKeys[provider.id] === true;

    return {
      // Never ask the backend to reuse a saved key when the user entered a new
      // key or marked the saved key for clearing. The backend also rejects
      // reusing a saved key if base_url differs from the persisted endpoint.
      provider_id:
        !draftKey && !wantsClear && provider.has_api_key ? provider.id : null,
      base_url: provider.base_url,
      model: provider.model,
      provider: provider.provider,
      compat: provider.compat,
      api_key: draftKey || null,
    };
  };

  const fetchModels = async (provider: LlmProviderView) => {
    const requestId = (modelRequests.current[provider.id] ?? 0) + 1;
    modelRequests.current[provider.id] = requestId;

    setModelsLoading((current) => ({ ...current, [provider.id]: true }));
    setModelErrors((current) => {
      const next = { ...current };
      delete next[provider.id];
      return next;
    });

    try {
      const result = await fetchLlmModels(buildProbeInput(provider));
      if (modelRequests.current[provider.id] !== requestId) return;
      setModelsByProvider((current) => ({
        ...current,
        [provider.id]: result.models,
      }));
    } catch (fetchError: unknown) {
      if (modelRequests.current[provider.id] !== requestId) return;
      setModelErrors((current) => ({
        ...current,
        [provider.id]: formatLlmError(fetchError),
      }));
    } finally {
      if (modelRequests.current[provider.id] === requestId) {
        setModelsLoading((current) => ({
          ...current,
          [provider.id]: false,
        }));
      }
    }
  };

  const testConnection = async (provider: LlmProviderView) => {
    const requestId = (probeRequests.current[provider.id] ?? 0) + 1;
    probeRequests.current[provider.id] = requestId;

    setProbes((current) => ({
      ...current,
      [provider.id]: { status: 'loading' },
    }));

    try {
      const result = await testLlmConnection(buildProbeInput(provider));
      if (probeRequests.current[provider.id] !== requestId) return;
      setProbes((current) => ({
        ...current,
        [provider.id]: { status: 'ok', result },
      }));
    } catch (probeError: unknown) {
      if (probeRequests.current[provider.id] !== requestId) return;
      setProbes((current) => ({
        ...current,
        [provider.id]: {
          status: 'error',
          error: formatLlmError(probeError),
        },
      }));
    }
  };

  const submit = async () => {
    if (!settings || busy) return;

    setBusy(true);
    setError(null);
    setSaved(false);

    try {
      const input: LlmSettingsInput = {
        active_id: settings.active_id,
        providers: settings.providers.map((provider) => ({
          id: provider.id,
          name: provider.name,
          base_url: provider.base_url,
          model: provider.model,
          provider: provider.provider,
          compat: provider.compat,
          api_key: (keyDrafts[provider.id] ?? '').trim() || null,
          clear_api_key: clearKeys[provider.id] === true,
        })),
      };

      const savedSettings = await saveLlmSettings(input);
      setSettings(savedSettings);
      setSelectedId(
        savedSettings.active_id || savedSettings.providers[0]?.id || null,
      );
      setKeyDrafts({});
      setClearKeys({});
      setSaved(true);
      onSaved(savedSettings);
    } catch (saveError: unknown) {
      setError(ipcErrorMessage(saveError));
    } finally {
      setBusy(false);
    }
  };

  if (!open) return null;

  const selectedIsCli = selected ? isCliProvider(selected.provider) : false;
  const keyDraft = selected ? keyDrafts[selected.id] ?? '' : '';
  const models = selected ? modelsByProvider[selected.id] ?? [] : [];
  const probe = selected ? probes[selected.id] : undefined;
  const datalistId = `llm-models-${selectedIndex}`;

  return (
    <div
      className="fixed inset-0 z-10 flex items-center justify-center bg-black/[0.55] p-6"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="设置"
    >
      <div
        className="flex h-[min(640px,100%)] w-[min(900px,100%)] flex-col overflow-hidden rounded-[14px] border border-border bg-bg-raised shadow-[0_24px_80px_rgba(0,0,0,0.45)]"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex items-start justify-between border-b border-border px-[22px] pb-3.5 pt-[18px]">
          <div>
            <h2 className="m-0 text-[17px]">设置</h2>
            <p className="mt-1 text-xs text-fg-dim">
              模型服务、网络与检索源配置。
            </p>
          </div>
          <button
            className="rounded-md px-2 py-1 text-base text-fg-dim hover:bg-bg-hover hover:text-fg"
            onClick={onClose}
            aria-label="关闭"
          >
            ✕
          </button>
        </header>

        <div className="grid min-h-0 flex-1 grid-cols-[240px_1fr]">
          <aside className="flex flex-col gap-1 overflow-y-auto border-r border-border p-3">
            <div className="flex items-center justify-between px-2 pb-2 pt-1 text-[11px] uppercase tracking-[0.6px] text-fg-dim">
              <span>模型服务</span>
              {(settings?.providers.length ?? 0) > 1 && (
                <span className="text-[10px] normal-case tracking-normal opacity-75">
                  可拖拽排序
                </span>
              )}
            </div>

            <div
              ref={providerListRef}
              className={`flex flex-col gap-1 ${draggingId ? 'select-none' : ''}`}
            >
              {settings?.providers.map((provider, index) => {
                const isDragged = draggingId === provider.id;
                const showTopLine =
                  draggingId !== null && dropIndex === index && !isDragged;
                const showBottomLine =
                  draggingId !== null &&
                  index === settings.providers.length - 1 &&
                  dropIndex === settings.providers.length &&
                  !isDragged;

                return (
                  <div key={provider.id} data-provider-row={provider.id} className="relative">
                    {showTopLine && (
                      <div className="pointer-events-none absolute -top-1 left-1 right-1 z-10 h-0.5 rounded-full bg-accent" />
                    )}
                    <button
                      className={`group flex w-full items-center gap-2 rounded-[9px] border px-2 py-2.5 text-left text-inherit transition-colors ${
                        isDragged
                          ? 'cursor-grabbing border-accent/60 bg-bg-hover opacity-50'
                          : page === 'providers' && provider.id === selectedId
                            ? 'cursor-grab border-accent bg-bg-hover'
                            : 'cursor-grab border-transparent hover:bg-bg-hover'
                      }`}
                      onPointerDown={(event) =>
                        startProviderDrag(event, provider.id, index)
                      }
                      onClick={() => {
                        if (suppressClickRef.current) return;
                        setSelectedId(provider.id);
                        setPage('providers');
                      }}
                    >
                      {settings.providers.length > 1 && (
                        <span
                          className="flex-none select-none text-[11px] leading-none text-fg-dim/45 group-hover:text-fg-dim"
                          aria-hidden="true"
                          title="按住拖拽调整顺序"
                        >
                          ⋮⋮
                        </span>
                      )}
                      <span className="grid h-[30px] w-[30px] flex-none place-items-center rounded-lg border border-border bg-bg text-xs font-semibold text-accent">
                        {provider.name.trim().slice(0, 1) || '?'}
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-[13px] font-medium">
                          {provider.name || '未命名服务商'}
                        </span>
                        <span className="truncate text-[11px] text-fg-dim">
                          {provider.model ||
                            (isCliProvider(provider.provider)
                              ? 'CLI 默认模型'
                              : '未设置模型')}
                        </span>
                      </span>
                      <span
                        className={`flex-none text-[10px] ${
                          isCliProvider(provider.provider) || provider.has_api_key
                            ? 'text-ok'
                            : 'text-fg-dim'
                        }`}
                      >
                        {isCliProvider(provider.provider)
                          ? '本地 CLI'
                          : provider.has_api_key
                            ? '已配置'
                            : '未配置'}
                      </span>
                      {provider.id === settings.active_id && (
                        <span className="flex-none rounded-full bg-[rgba(110,168,254,0.16)] px-1.5 py-px text-[10px] text-accent">
                          当前
                        </span>
                      )}
                    </button>
                    {showBottomLine && (
                      <div className="pointer-events-none absolute -bottom-1 left-1 right-1 z-10 h-0.5 rounded-full bg-accent" />
                    )}
                  </div>
                );
              })}
            </div>

            <button
              className="mt-1.5 rounded-[9px] border border-dashed border-border px-2.5 py-2.5 text-left text-[12.5px] text-fg-dim hover:border-accent hover:text-accent"
              onClick={() => {
                addProvider();
                setPage('providers');
              }}
            >
              ＋ 新增服务商
            </button>

            <div className="mt-2 border-t border-border pt-3">
              <div className="px-2 pb-2 text-[11px] uppercase tracking-[0.6px] text-fg-dim">
                其他
              </div>
              <button
                className={`flex w-full items-center gap-2.5 rounded-[9px] border px-2.5 py-2.5 text-left text-inherit transition-colors ${
                  page === 'network'
                    ? 'border-accent bg-bg-hover'
                    : 'border-transparent hover:bg-bg-hover'
                }`}
                onClick={() => setPage('network')}
              >
                <span className="grid h-[30px] w-[30px] flex-none place-items-center rounded-lg border border-border bg-bg text-xs text-accent">
                  网
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-[13px] font-medium">网络</span>
                  <span className="truncate text-[11px] text-fg-dim">
                    {settings?.academic_direct ? '学术源直连' : '跟随系统代理'}
                  </span>
                </span>
              </button>
            </div>
          </aside>

          <section className="overflow-y-auto px-[22px] py-[18px]">
            {page === 'network' ? (
              <div className="flex flex-col gap-4">
                <SettingsCard
                  title="学术检索源"
                  description="控制 arXiv 与 OpenAlex 请求是否绕过系统代理。"
                >
                  <label className="flex items-start justify-between gap-4">
                    <span className="min-w-0">
                      <span className="block text-[13px]">学术源直连</span>
                      <span className="mt-0.5 block text-[11px] leading-relaxed text-fg-dim">
                        arXiv / OpenAlex 绕过系统代理直连；模型请求与 PDF 下载仍走代理。
                      </span>
                    </span>
                    <select
                      className={`${selectClass} w-[130px] flex-none`}
                      value={settings?.academic_direct ? 'direct' : 'system'}
                      onChange={(event) =>
                        void updateAcademicDirect(
                          event.target.value === 'direct',
                        )
                      }
                      disabled={!settings || networkBusy}
                    >
                      <option value="system">跟随系统代理</option>
                      <option value="direct">直连</option>
                    </select>
                  </label>
                  {networkError && (
                    <p className="m-0 text-[11px] text-danger">{networkError}</p>
                  )}
                </SettingsCard>

                <SettingsCard
                  title="什么时候需要直连"
                  description="仅影响学术检索源，不改变模型与 PDF 下载的网络路径。"
                >
                  <p className="m-0 text-[12px] leading-relaxed text-fg-dim">
                    代理出口被 arXiv 或 OpenAlex 限流（HTTP 429）时可切换为直连；修改立即生效并写入
                    settings.json。若你的网络必须依赖代理才能访问学术源，请保持「跟随系统代理」。
                  </p>
                </SettingsCard>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {!settings && !error && (
                  <p className="px-4 py-6 text-[13px] text-fg-dim">加载中…</p>
                )}
                {error && (
                  <div className="rounded-lg border border-danger px-3.5 py-2.5 text-[13px] text-danger">
                    {error}
                  </div>
                )}

                {settings && !selected && (
                  <p className="px-4 py-6 text-[13px] text-fg-dim">
                    选择或新增一个服务商。
                  </p>
                )}

                {settings && selected && (
                  <div className="flex flex-col gap-4">
                    <div
                      className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3 ${
                        selected.id === settings.active_id
                          ? 'border-accent/45 bg-[rgba(110,168,254,0.10)]'
                          : 'border-border bg-bg'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-semibold">
                            {selected.name || '未命名服务商'}
                          </span>
                          {selected.id === settings.active_id && (
                            <span className="shrink-0 rounded-full bg-accent px-2 py-0.5 text-[11px] font-medium text-white">
                              ✓ 当前使用中
                            </span>
                          )}
                        </div>
                        <p className="m-0 mt-0.5 text-[11.5px] text-fg-dim">
                          {selected.id === settings.active_id
                            ? '摘要、问答、翻译与审稿均将使用此服务。'
                            : '点击右侧按钮切换为此服务，保存后生效。'}
                        </p>
                      </div>
                      {selected.id !== settings.active_id && (
                        <button
                          type="button"
                          className="shrink-0 rounded-lg border border-accent bg-accent px-4 py-2 text-[13px] font-semibold text-white shadow-[0_2px_10px_rgba(110,168,254,0.35)] transition-opacity hover:opacity-90"
                          onClick={setActive}
                        >
                          ★ 设为当前服务
                        </button>
                      )}
                    </div>

                    <SettingsCard
                      title="服务商"
                      description="选择预设或自定义，名称仅用于本地区分。"
                    >
                <label className={fieldClass}>
                  <span className={fieldLabelClass}>Provider 预设</span>
                  <select
                    className={inputClass}
                    value={selected.provider}
                    onChange={(event) =>
                      applyProfile(event.target.value as ProviderProfileId)
                    }
                  >
                    {catalog.map((profile) => (
                      <option key={profile.id} value={profile.id}>
                        {profile.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className={fieldClass}>
                  <span className={fieldLabelClass}>名称</span>
                  <input
                    className={inputClass}
                    value={selected.name}
                    onChange={(event) => updateField('name', event.target.value)}
                    placeholder="例如：MiniMax"
                    spellCheck={false}
                  />
                </label>
                    </SettingsCard>

                    <SettingsCard
                      title={selectedIsCli ? '本地 CLI' : '连接'}
                      description={
                        selectedIsCli
                          ? '直接调用本机已登录的 CLI。默认禁用工具调用并在隔离空目录运行，防止 PDF 提示词注入。'
                          : 'Base URL 指向 OpenAI 兼容端点；API Key 只写不读。'
                      }
                    >
                <label className={fieldClass}>
                  <span className={fieldLabelClass}>
                    {selectedIsCli ? 'CLI 命令或绝对路径' : 'Base URL'}
                  </span>
                  <input
                    className={inputClass}
                    value={selected.base_url}
                    onChange={(event) =>
                      updateField('base_url', event.target.value)
                    }
                    placeholder={
                      selectedIsCli
                        ? selectedProfile?.default_base_url ||
                          '/Users/you/.local/bin/claude'
                        : selectedProfile?.default_base_url ||
                          'https://gateway.example/v1'
                    }
                    spellCheck={false}
                  />
                </label>

                {!selectedIsCli && (
                  <>
                <label className={fieldClass}>
                  <span className={fieldLabelClass}>API Key</span>
                  <div className="flex gap-1.5">
                    <input
                      className={`${inputClass} min-w-0 flex-1`}
                      type={keyVisible ? 'text' : 'password'}
                      value={keyDraft}
                      onChange={(event) =>
                        setKeyDraft(selected.id, event.target.value)
                      }
                      placeholder={
                        selected.has_api_key
                          ? '已保存，留空则不修改'
                          : '粘贴 API Key'
                      }
                      autoComplete="new-password"
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className={ghostButtonClass}
                      onClick={() => setKeyVisible((visible) => !visible)}
                    >
                      {keyVisible ? '隐藏' : '显示'}
                    </button>
                  </div>
                </label>

                {selected.has_api_key && (
                  <div className="-mt-1 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="text-xs text-accent hover:underline"
                      onClick={() => toggleClearKey(selected.id)}
                    >
                      {clearKeys[selected.id]
                        ? '取消清除已保存的 Key'
                        : '清除已保存的 Key'}
                    </button>
                    {clearKeys[selected.id] && (
                      <span className="text-xs text-fg-dim">
                        保存后将删除该服务商的 key
                      </span>
                    )}
                  </div>
                )}
                  </>
                )}
                    </SettingsCard>

                    <SettingsCard
                      title="模型"
                      description={
                        selectedIsCli
                          ? '可选覆盖模型名，留空则使用该 CLI 的默认模型。点击「测试连接」验证本机 CLI 与登录态。'
                          : '选择服务商提供的模型，或手动填写模型 ID。'
                      }
                    >
                <label className={fieldClass}>
                  <span className={fieldLabelClass}>
                    {selectedIsCli ? '模型（可选）' : '模型'}
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    <input
                      className={`${inputClass} min-w-0 flex-1 basis-40`}
                      list={datalistId}
                      value={selected.model}
                      onChange={(event) =>
                        updateField('model', event.target.value)
                      }
                      placeholder={
                        selectedIsCli
                          ? '留空则使用 CLI 默认模型'
                          : selectedProfile?.default_model ||
                            '手动输入模型 ID'
                      }
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className={ghostButtonClass}
                      onClick={() => void fetchModels(selected)}
                      disabled={modelsLoading[selected.id] === true}
                    >
                      {modelsLoading[selected.id]
                        ? '拉取中…'
                        : selectedIsCli
                          ? '常用模型'
                          : '拉取模型'}
                    </button>
                    <button
                      type="button"
                      className={ghostButtonClass}
                      onClick={() => void testConnection(selected)}
                      disabled={probe?.status === 'loading'}
                    >
                      测试连接
                    </button>
                  </div>
                  <datalist id={datalistId}>
                    {models.map((model) => (
                      <option key={model} value={model} />
                    ))}
                  </datalist>
                </label>

                {modelsByProvider[selected.id] && (
                  <p className="mt-1.5 text-xs text-fg-dim">
                    已获取 {models.length} 个模型，可直接选择或手动输入
                  </p>
                )}
                {modelErrors[selected.id] && (
                  <div className="rounded-lg border border-danger px-3.5 py-2.5 text-[13px] text-danger">
                    {modelErrors[selected.id]}
                  </div>
                )}
                {probe?.status === 'loading' && (
                  <p className="mt-1.5 text-xs text-fg-dim">正在测试连接…</p>
                )}
                {probe?.status === 'ok' && probe.result && (
                  <p className="mt-2 text-xs text-ok">
                    连接成功 · {probe.result.latency_ms} ms · {probe.result.model}
                  </p>
                )}
                {probe?.status === 'error' && (
                  <div className="rounded-lg border border-danger px-3.5 py-2.5 text-[13px] text-danger">
                    {probe.error}
                  </div>
                )}
                    </SettingsCard>

                {!selectedIsCli && (
                <details className="rounded-xl border border-border bg-bg p-4">
                  <summary className="cursor-pointer text-[13px] font-medium">
                    高级兼容性
                  </summary>
                  <div className="mt-3 grid gap-2">
                    <label className="flex items-center justify-between gap-3 text-xs text-fg-dim">
                      <span>JSON 模式</span>
                      <select
                        className={`${selectClass} max-w-[280px]`}
                        value={
                          selected.compat.json_mode === undefined ||
                          selected.compat.json_mode === null
                            ? 'auto'
                            : selected.compat.json_mode
                              ? 'on'
                              : 'off'
                        }
                        onChange={(event) =>
                          updateCompat(
                            'json_mode',
                            event.target.value === 'auto'
                              ? undefined
                              : event.target.value === 'on',
                          )
                        }
                      >
                        <option value="auto">
                          跟随预设（
                          {selectedProfile?.capabilities.json_mode
                            ? '开启'
                            : '关闭'}
                          ）
                        </option>
                        <option value="on">开启</option>
                        <option value="off">关闭</option>
                      </select>
                    </label>

                    <label className="flex items-center justify-between gap-3 text-xs text-fg-dim">
                      <span>max tokens 字段</span>
                      <select
                        className={`${selectClass} max-w-[280px]`}
                        value={selected.compat.max_tokens_field ?? 'auto'}
                        onChange={(event) =>
                          updateCompat(
                            'max_tokens_field',
                            event.target.value === 'auto'
                              ? undefined
                              : (event.target.value as MaxTokensField),
                          )
                        }
                      >
                        <option value="auto">
                          跟随预设（
                          {selectedProfile?.capabilities.max_tokens_field}
                          ）
                        </option>
                        <option value="max_tokens">max_tokens</option>
                        <option value="max_completion_tokens">
                          max_completion_tokens
                        </option>
                      </select>
                    </label>

                    <label className="flex items-center justify-between gap-3 text-xs text-fg-dim">
                      <span>Thinking 模式</span>
                      <select
                        className={`${selectClass} max-w-[280px]`}
                        value={selected.compat.thinking_mode ?? 'auto'}
                        onChange={(event) =>
                          updateCompat(
                            'thinking_mode',
                            event.target.value === 'auto'
                              ? undefined
                              : (event.target.value as ThinkingMode),
                          )
                        }
                      >
                        <option value="auto">
                          跟随预设（
                          {thinkingModeLabel(
                            selectedProfile?.capabilities.thinking_mode ??
                              'default',
                          )}
                          ）
                        </option>
                        <option value="default">默认（不发送）</option>
                        <option value="disabled">禁用</option>
                        <option value="adaptive">自适应</option>
                      </select>
                    </label>

                    <label className="flex items-center justify-between gap-3 text-xs text-fg-dim">
                      <span>Thinking 参数格式</span>
                      <select
                        className={`${selectClass} max-w-[280px]`}
                        value={selected.compat.thinking_format ?? 'auto'}
                        onChange={(event) =>
                          updateCompat(
                            'thinking_format',
                            event.target.value === 'auto'
                              ? undefined
                              : (event.target.value as ThinkingFormat),
                          )
                        }
                      >
                        <option value="auto">
                          跟随预设（
                          {selectedProfile?.capabilities.thinking_format}
                          ）
                        </option>
                        <option value="thinking">thinking</option>
                        <option value="enable_thinking">enable_thinking</option>
                      </select>
                    </label>

                    <label className="flex items-center justify-between gap-3 text-xs text-fg-dim">
                      <span>Temperature 参数</span>
                      <select
                        className={`${selectClass} max-w-[280px]`}
                        value={
                          selected.compat.send_temperature === undefined ||
                          selected.compat.send_temperature === null
                            ? 'auto'
                            : selected.compat.send_temperature
                              ? 'on'
                              : 'off'
                        }
                        onChange={(event) =>
                          updateCompat(
                            'send_temperature',
                            event.target.value === 'auto'
                              ? undefined
                              : event.target.value === 'on',
                          )
                        }
                      >
                        <option value="auto">自动（推理模型默认省略）</option>
                        <option value="on">始终发送</option>
                        <option value="off">不发送</option>
                      </select>
                    </label>
                  </div>
                </details>
                )}

                <div className="mt-1.5 flex items-center justify-end gap-2">
                  <button
                    className="rounded-md border border-[rgba(255,122,122,0.45)] px-3.5 py-1.5 text-[12.5px] text-danger hover:bg-[rgba(255,122,122,0.12)] disabled:opacity-45"
                    onClick={() => removeProvider(selected.id)}
                    disabled={settings.providers.length <= 1}
                  >
                    删除此服务商
                  </button>
                </div>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>

        <footer className="flex items-center justify-between gap-3 border-t border-border px-[22px] py-3">
          <span className="text-xs text-fg-dim">
            {page === 'network'
              ? '网络设置修改后立即生效。'
              : saved
                ? '已保存'
                : selectedIsCli
                  ? '本地 CLI 复用本机登录态，默认禁用工具调用。'
                  : 'API key 保存在本机 credentials.json，不会写入日志。'}
          </span>
          <div className="flex gap-2">
            <button
              className="rounded-md border border-border bg-transparent px-4 py-[7px] text-fg-dim"
              onClick={onClose}
            >
              关闭
            </button>
            {page === 'providers' && (
              <button
                className="rounded-md border border-accent bg-accent px-4 py-[7px] text-white disabled:opacity-45"
                onClick={() => void submit()}
                disabled={busy || !settings || settings.providers.length === 0}
              >
                {busy ? '保存中' : '保存'}
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
