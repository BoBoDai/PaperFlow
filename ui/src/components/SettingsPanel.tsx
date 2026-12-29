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
import { useI18n } from '../hooks/useI18n';
import { useTheme } from '../hooks/useTheme';
import { TRANSLATION_LANGUAGES, type Locale } from '../lib/i18n';
import { formatLlmError, ipcErrorMessage } from '../lib/ipcError';
import { reorderList } from '../lib/list';
import { THEME_ORDER } from '../lib/theme';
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
  TranslationLanguage,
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

type SettingsPage = 'providers' | 'general' | 'network';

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

export default function SettingsPanel({
  open,
  onClose,
  onSaved,
}: SettingsPanelProps) {
  const {
    locale,
    setLocale,
    translationLanguage,
    setTranslationLanguage,
    t,
  } = useI18n();
  const { theme, setTheme } = useTheme();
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
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const [networkBusy, setNetworkBusy] = useState(false);
  const [networkError, setNetworkError] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);

  const savedSnapshotRef = useRef<string>('');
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
      setConfirmDiscardOpen(false);
      return;
    }

    let cancelled = false;
    setBusy(true);
    setError(null);
    setSaved(false);
    setConfirmDiscardOpen(false);
    setPage('providers');
    setKeyVisible(false);

    Promise.all([getLlmSettings(), getLlmProviderCatalog()])
      .then(([loaded, providerCatalog]) => {
        if (cancelled) return;
        savedSnapshotRef.current = JSON.stringify({
          active_id: loaded.active_id,
          providers: loaded.providers,
        });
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

  const isDirty = Boolean(
    settings &&
      (JSON.stringify({
        active_id: settings.active_id,
        providers: settings.providers,
      }) !== savedSnapshotRef.current ||
        Object.values(keyDrafts).some((draft) => draft.trim().length > 0) ||
        Object.values(clearKeys).some(Boolean)),
  );

  const requestClose = useCallback(() => {
    if (isDirty) {
      setConfirmDiscardOpen(true);
      return;
    }
    setConfirmDiscardOpen(false);
    onClose();
  }, [isDirty, onClose]);

  useEffect(() => {
    if (!isDirty && confirmDiscardOpen) {
      setConfirmDiscardOpen(false);
    }
  }, [isDirty, confirmDiscardOpen]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (confirmDiscardOpen) {
        setConfirmDiscardOpen(false);
        return;
      }
      requestClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, confirmDiscardOpen, requestClose]);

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
          let orderChanged = false;
          setSettings((current) => {
            if (!current) return current;
            const reordered = reorderList(current.providers, from, insertAt);
            const changed = reordered.some(
              (item, idx) => item.id !== current.providers[idx]?.id,
            );
            if (!changed) return current;
            orderChanged = true;
            return { ...current, providers: reordered };
          });
          if (orderChanged) {
            setSaved(false);
          }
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
      name: t.newProviderName,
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
      savedSnapshotRef.current = JSON.stringify({
        active_id: savedSettings.active_id,
        providers: savedSettings.providers,
      });
      setSettings(savedSettings);
      setSelectedId((prev) =>
        prev && savedSettings.providers.some((p) => p.id === prev)
          ? prev
          : savedSettings.active_id || savedSettings.providers[0]?.id || null,
      );
      setKeyDrafts({});
      setClearKeys({});
      setConfirmDiscardOpen(false);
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
      onClick={requestClose}
      role="dialog"
      aria-modal="true"
      aria-label={t.settings}
    >
      <div
        className="flex h-[min(640px,100%)] w-[min(900px,100%)] flex-col overflow-hidden rounded-[14px] border border-border bg-bg-raised shadow-[0_24px_80px_rgba(0,0,0,0.45)]"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex items-start justify-between border-b border-border px-[22px] pb-3.5 pt-[18px]">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="m-0 text-[17px]">{t.settings}</h2>
              {isDirty && (
                <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[10.5px] font-medium text-accent">
                  {t.unsavedBadge}
                </span>
              )}
            </div>
            <p className="mt-1 text-xs text-fg-dim">{t.settingsSubtitle}</p>
          </div>
          <button
            className="rounded-md px-2 py-1 text-base text-fg-dim hover:bg-bg-hover hover:text-fg"
            onClick={requestClose}
            aria-label={t.close}
          >
            ✕
          </button>
        </header>

        {confirmDiscardOpen && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-danger/40 bg-danger/10 px-[22px] py-2.5 text-xs">
            <span className="text-danger">{t.unsavedChangesConfirm}</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="rounded-md border border-border bg-bg-raised px-2.5 py-1 text-xs text-fg-dim hover:border-accent hover:text-fg"
                onClick={() => setConfirmDiscardOpen(false)}
              >
                {t.keepEditing}
              </button>
              <button
                type="button"
                className="rounded-md border border-danger px-2.5 py-1 text-xs text-danger hover:bg-danger/15"
                onClick={() => {
                  setConfirmDiscardOpen(false);
                  onClose();
                }}
              >
                {t.discardAndClose}
              </button>
            </div>
          </div>
        )}

        <div className="grid min-h-0 flex-1 grid-cols-[240px_1fr]">
          <aside className="flex flex-col gap-1 overflow-y-auto border-r border-border p-3">
            <div className="flex shrink-0 items-center justify-between px-2 pb-2 pt-1 text-[11px] uppercase tracking-[0.6px] text-fg-dim">
              <span>{t.modelServices}</span>
              {(settings?.providers.length ?? 0) > 1 && (
                <span className="text-[10px] normal-case tracking-normal opacity-75">
                  {t.dragToReorder}
                </span>
              )}
            </div>

            <div
              ref={providerListRef}
              className={`flex shrink-0 flex-col gap-1 ${draggingId ? 'select-none' : ''}`}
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
                          title={t.dragHandleTitle}
                        >
                          ⋮⋮
                        </span>
                      )}
                      <span className="grid h-[30px] w-[30px] flex-none place-items-center rounded-lg border border-border bg-bg text-xs font-semibold text-accent">
                        {provider.name.trim().slice(0, 1) || '?'}
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-[13px] font-medium">
                          {provider.name || t.unnamedProvider}
                        </span>
                        <span className="truncate text-[11px] text-fg-dim">
                          {provider.model ||
                            (isCliProvider(provider.provider)
                              ? t.cliDefaultModel
                              : t.modelUnset)}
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
                          ? t.localCliBadge
                          : provider.has_api_key
                            ? t.configuredBadge
                            : t.unconfiguredBadge}
                      </span>
                      {provider.id === settings.active_id && (
                        <span className="flex-none rounded-full bg-accent/15 px-1.5 py-px text-[10px] text-accent">
                          {t.activeBadge}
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
              {t.addProvider}
            </button>

            <div className="mt-2 border-t border-border pt-3">
              <div className="px-2 pb-2 text-[11px] uppercase tracking-[0.6px] text-fg-dim">
                {t.otherSection}
              </div>
              <button
                className={`mb-1 flex w-full items-center gap-2.5 rounded-[9px] border px-2.5 py-2.5 text-left text-inherit transition-colors ${
                  page === 'general'
                    ? 'border-accent bg-bg-hover'
                    : 'border-transparent hover:bg-bg-hover'
                }`}
                onClick={() => setPage('general')}
              >
                <span className="grid h-[30px] w-[30px] flex-none place-items-center rounded-lg border border-border bg-bg text-xs font-semibold text-accent">
                  Aa
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-[13px] font-medium">
                    {t.generalTitle}
                  </span>
                  <span className="truncate text-[11px] text-fg-dim">
                    {locale === 'zh' ? t.languageZhOption : t.languageEnOption}
                    {' · '}
                    {t.themeModeLabel(theme)}
                  </span>
                </span>
              </button>
              <button
                className={`flex w-full items-center gap-2.5 rounded-[9px] border px-2.5 py-2.5 text-left text-inherit transition-colors ${
                  page === 'network'
                    ? 'border-accent bg-bg-hover'
                    : 'border-transparent hover:bg-bg-hover'
                }`}
                onClick={() => setPage('network')}
              >
                <span className="grid h-[30px] w-[30px] flex-none place-items-center rounded-lg border border-border bg-bg text-xs text-accent">
                  🌐
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-[13px] font-medium">{t.networkTitle}</span>
                  <span className="truncate text-[11px] text-fg-dim">
                    {settings?.academic_direct
                      ? t.academicDirectLabel
                      : t.systemProxyLabel}
                  </span>
                </span>
              </button>
            </div>
          </aside>

          <section className="overflow-y-auto px-[22px] py-[18px]">
            {page === 'general' ? (
              <div className="flex flex-col gap-4">
                <SettingsCard
                  title={t.languageCardTitle}
                  description={t.languageCardDesc}
                >
                  <label className="flex items-start justify-between gap-4">
                    <span className="min-w-0">
                      <span className="block text-[13px]">
                        {t.interfaceLanguageLabel}
                      </span>
                      <span className="mt-0.5 block text-[11px] leading-relaxed text-fg-dim">
                        {t.interfaceLanguageDesc}
                      </span>
                    </span>
                    <select
                      className={`${selectClass} w-[180px] flex-none`}
                      value={locale}
                      onChange={(event) =>
                        setLocale(event.target.value as Locale)
                      }
                    >
                      <option value="zh">{t.languageZhOption}</option>
                      <option value="en">{t.languageEnOption}</option>
                    </select>
                  </label>

                  <label className="flex items-start justify-between gap-4 border-t border-border pt-3">
                    <span className="min-w-0">
                      <span className="block text-[13px]">
                        {t.translationLanguageLabel}
                      </span>
                      <span className="mt-0.5 block text-[11px] leading-relaxed text-fg-dim">
                        {t.translationLanguageDesc}
                      </span>
                    </span>
                    <select
                      className={`${selectClass} w-[180px] flex-none`}
                      value={translationLanguage}
                      onChange={(event) =>
                        setTranslationLanguage(
                          event.target.value as TranslationLanguage,
                        )
                      }
                    >
                      {TRANSLATION_LANGUAGES.map((lang) => (
                        <option key={lang} value={lang}>
                          {t.translationLanguageName(lang)}
                        </option>
                      ))}
                    </select>
                  </label>
                </SettingsCard>

                <SettingsCard
                  title={t.appearanceCardTitle}
                  description={t.appearanceCardDesc}
                >
                  <div className="grid grid-cols-4 gap-2">
                    {THEME_ORDER.map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                          theme === mode
                            ? 'border-accent bg-bg-hover text-accent'
                            : 'border-border text-fg-dim hover:border-accent hover:text-fg'
                        }`}
                        onClick={() => setTheme(mode)}
                        aria-pressed={theme === mode}
                      >
                        {t.themeModeLabel(mode)}
                      </button>
                    ))}
                  </div>
                </SettingsCard>
              </div>
            ) : page === 'network' ? (
              <div className="flex flex-col gap-4">
                <SettingsCard
                  title={t.academicSourceCardTitle}
                  description={t.academicSourceCardDesc}
                >
                  <label className="flex items-start justify-between gap-4">
                    <span className="min-w-0">
                      <span className="block text-[13px]">
                        {t.academicDirectLabel}
                      </span>
                      <span className="mt-0.5 block text-[11px] leading-relaxed text-fg-dim">
                        {t.academicDirectOptionDesc}
                      </span>
                    </span>
                    <select
                      className={`${selectClass} w-[150px] flex-none`}
                      value={settings?.academic_direct ? 'direct' : 'system'}
                      onChange={(event) =>
                        void updateAcademicDirect(
                          event.target.value === 'direct',
                        )
                      }
                      disabled={!settings || networkBusy}
                    >
                      <option value="system">{t.systemProxyLabel}</option>
                      <option value="direct">{t.directOption}</option>
                    </select>
                  </label>
                  {networkError && (
                    <p className="m-0 text-[11px] text-danger">{networkError}</p>
                  )}
                </SettingsCard>

                <SettingsCard
                  title={t.whenDirectTitle}
                  description={t.whenDirectDesc}
                >
                  <p className="m-0 text-[12px] leading-relaxed text-fg-dim">
                    {t.whenDirectBody}
                  </p>
                </SettingsCard>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {!settings && !error && (
                  <p className="px-4 py-6 text-[13px] text-fg-dim">
                    {t.loading}
                  </p>
                )}
                {error && (
                  <div className="rounded-lg border border-danger px-3.5 py-2.5 text-[13px] text-danger">
                    {error}
                  </div>
                )}

                {settings && !selected && (
                  <p className="px-4 py-6 text-[13px] text-fg-dim">
                    {t.selectOrAddProvider}
                  </p>
                )}

                {settings && selected && (
                  <div className="flex flex-col gap-4">
                    <div
                      className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3 ${
                        selected.id === settings.active_id
                          ? 'border-accent/45 bg-accent/10'
                          : 'border-border bg-bg'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-semibold">
                            {selected.name || t.unnamedProvider}
                          </span>
                          {selected.id === settings.active_id && (
                            <span className="shrink-0 rounded-full bg-accent px-2 py-0.5 text-[11px] font-medium text-accent-fg">
                              {t.activeNowPill}
                            </span>
                          )}
                        </div>
                        <p className="m-0 mt-0.5 text-[11.5px] text-fg-dim">
                          {selected.id === settings.active_id
                            ? t.activeProviderDesc
                            : t.inactiveProviderDesc}
                        </p>
                      </div>
                      {selected.id !== settings.active_id && (
                        <button
                          type="button"
                          className="shrink-0 rounded-lg border border-accent bg-accent px-4 py-2 text-[13px] font-semibold text-accent-fg transition-opacity hover:opacity-90"
                          onClick={setActive}
                        >
                          {t.setActivePrimaryBtn}
                        </button>
                      )}
                    </div>

                    <SettingsCard
                      title={t.providerCardTitle}
                      description={t.providerCardDesc}
                    >
                <label className={fieldClass}>
                  <span className={fieldLabelClass}>
                    {t.providerPresetLabel}
                  </span>
                  <select
                    className={inputClass}
                    value={selected.provider}
                    onChange={(event) =>
                      applyProfile(event.target.value as ProviderProfileId)
                    }
                  >
                    {catalog.map((profile) => (
                      <option key={profile.id} value={profile.id}>
                        {t.providerPresetName(profile.id, profile.label)}
                      </option>
                    ))}
                  </select>
                </label>

                <label className={fieldClass}>
                  <span className={fieldLabelClass}>{t.nameLabel}</span>
                  <input
                    className={inputClass}
                    value={selected.name}
                    onChange={(event) => updateField('name', event.target.value)}
                    placeholder={t.namePlaceholder}
                    spellCheck={false}
                  />
                </label>
                    </SettingsCard>

                    <SettingsCard
                      title={
                        selectedIsCli ? t.cliCardTitle : t.connectionCardTitle
                      }
                      description={
                        selectedIsCli ? t.cliCardDesc : t.connectionCardDesc
                      }
                    >
                <label className={fieldClass}>
                  <span className={fieldLabelClass}>
                    {selectedIsCli ? t.cliCommandLabel : t.baseUrlLabel}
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
                  <span className={fieldLabelClass}>{t.apiKeyLabel}</span>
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
                          ? t.apiKeySavedPlaceholder
                          : t.apiKeyPastePlaceholder
                      }
                      autoComplete="new-password"
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className={ghostButtonClass}
                      onClick={() => setKeyVisible((visible) => !visible)}
                    >
                      {keyVisible ? t.hide : t.show}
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
                        ? t.cancelClearKey
                        : t.clearSavedKey}
                    </button>
                    {clearKeys[selected.id] && (
                      <span className="text-xs text-fg-dim">
                        {t.clearKeyHint}
                      </span>
                    )}
                  </div>
                )}
                  </>
                )}
                    </SettingsCard>

                    <SettingsCard
                      title={t.modelCardTitle}
                      description={
                        selectedIsCli ? t.modelCardDescCli : t.modelCardDescHttp
                      }
                    >
                <label className={fieldClass}>
                  <span className={fieldLabelClass}>
                    {selectedIsCli ? t.modelFieldCli : t.modelFieldHttp}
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
                          ? t.modelPlaceholderCli
                          : selectedProfile?.default_model ||
                            t.modelPlaceholderHttp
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
                        ? t.fetchingModels
                        : selectedIsCli
                          ? t.commonModelsBtn
                          : t.fetchModelsBtn}
                    </button>
                    <button
                      type="button"
                      className={ghostButtonClass}
                      onClick={() => void testConnection(selected)}
                      disabled={probe?.status === 'loading'}
                    >
                      {t.testConnectionBtn}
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
                    {t.fetchedModelsCount(models.length)}
                  </p>
                )}
                {modelErrors[selected.id] && (
                  <div className="rounded-lg border border-danger px-3.5 py-2.5 text-[13px] text-danger">
                    {modelErrors[selected.id]}
                  </div>
                )}
                {probe?.status === 'loading' && (
                  <p className="mt-1.5 text-xs text-fg-dim">
                    {t.testingConnection}
                  </p>
                )}
                {probe?.status === 'ok' && probe.result && (
                  <p className="mt-2 text-xs text-ok">
                    {t.connectionOk(probe.result.latency_ms, probe.result.model)}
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
                    {t.advancedCompat}
                  </summary>
                  <div className="mt-3 grid gap-2">
                    <label className="flex items-center justify-between gap-3 text-xs text-fg-dim">
                      <span>{t.jsonModeLabel}</span>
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
                          {t.followPreset(
                            selectedProfile?.capabilities.json_mode
                              ? t.enabled
                              : t.disabled,
                          )}
                        </option>
                        <option value="on">{t.enabled}</option>
                        <option value="off">{t.disabled}</option>
                      </select>
                    </label>

                    <label className="flex items-center justify-between gap-3 text-xs text-fg-dim">
                      <span>{t.maxTokensFieldLabel}</span>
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
                          {t.followPreset(
                            selectedProfile?.capabilities.max_tokens_field ?? '',
                          )}
                        </option>
                        <option value="max_tokens">max_tokens</option>
                        <option value="max_completion_tokens">
                          max_completion_tokens
                        </option>
                      </select>
                    </label>

                    <label className="flex items-center justify-between gap-3 text-xs text-fg-dim">
                      <span>{t.thinkingModeLabel}</span>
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
                          {t.followPreset(
                            t.thinkingModeValue(
                              selectedProfile?.capabilities.thinking_mode ??
                                'default',
                            ),
                          )}
                        </option>
                        <option value="default">
                          {t.thinkingModeValue('default')}
                        </option>
                        <option value="disabled">
                          {t.thinkingModeValue('disabled')}
                        </option>
                        <option value="adaptive">
                          {t.thinkingModeValue('adaptive')}
                        </option>
                      </select>
                    </label>

                    <label className="flex items-center justify-between gap-3 text-xs text-fg-dim">
                      <span>{t.thinkingFormatLabel}</span>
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
                          {t.followPreset(
                            selectedProfile?.capabilities.thinking_format ?? '',
                          )}
                        </option>
                        <option value="thinking">thinking</option>
                        <option value="enable_thinking">enable_thinking</option>
                      </select>
                    </label>

                    <label className="flex items-center justify-between gap-3 text-xs text-fg-dim">
                      <span>{t.temperatureLabel}</span>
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
                        <option value="auto">{t.temperatureAuto}</option>
                        <option value="on">{t.temperatureAlways}</option>
                        <option value="off">{t.temperatureNever}</option>
                      </select>
                    </label>
                  </div>
                </details>
                )}

                <div className="mt-1.5 flex items-center justify-end gap-2">
                  <button
                    className="rounded-md border border-danger/45 px-3.5 py-1.5 text-[12.5px] text-danger hover:bg-danger/12 disabled:opacity-45"
                    onClick={() => removeProvider(selected.id)}
                    disabled={settings.providers.length <= 1}
                  >
                    {t.deleteProviderBtn}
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
            {page === 'general'
              ? t.generalFooterHint
              : page === 'network'
                ? t.networkFooterHint
                : saved
                  ? t.savedNotice
                  : selectedIsCli
                    ? t.cliFooterHint
                    : t.httpFooterHint}
          </span>
          <div className="flex gap-2">
            <button
              className="rounded-md border border-border bg-transparent px-4 py-[7px] text-fg-dim"
              onClick={requestClose}
            >
              {t.close}
            </button>
            {page === 'providers' && (
              <button
                className="rounded-md border border-accent bg-accent px-4 py-[7px] font-medium text-accent-fg disabled:opacity-45"
                onClick={() => void submit()}
                disabled={busy || !settings || settings.providers.length === 0}
              >
                {busy ? t.saving : t.save}
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
