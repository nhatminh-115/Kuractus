import { getCurrentWindow } from '@tauri-apps/api/window';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { disable as disableAutostart, enable as enableAutostart } from '@tauri-apps/plugin-autostart';
import { isPermissionGranted, requestPermission, sendNotification } from '@tauri-apps/plugin-notification';
import { register, unregister } from '@tauri-apps/plugin-global-shortcut';
import { confirm } from '@tauri-apps/plugin-dialog';
import { Activity, Archive, CircleAlert, Cog, Database, FolderSync, Power, RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { toDesktopDroppedFile, type DesktopDroppedFilePayload } from '../../lib/desktopDrop';
import { migrateDesktopLibrary } from '../../lib/localFiles';
import { api, setApiToken } from '../../services/api';
import type { ModelCatalog, ProviderDiagnostic } from '../../types';
import { friendlyModelName } from '../../lib/modelName';
import { CustomSelect } from '../ui/CustomSelect';

export type RuntimePhase = 'stopped' | 'starting' | 'ready' | 'reconnecting' | 'degraded' | 'stopping' | 'error';
type ProviderType = 'unconfigured' | 'mock' | 'openai' | 'anthropic' | 'gemini' | 'deepseek' | 'local';

interface RuntimeSnapshot {
  phase: RuntimePhase;
  message: string;
  apiUrl: string;
  legacyDataDetected: boolean;
  legacyImportCompleted: boolean;
  provider: ProviderType;
  baseUrl: string;
  model: string;
  closeToTray: boolean;
  autostart: boolean;
  notifications: boolean;
  researchMode?: 'offline' | 'live';
  globalShortcut: string;
  hasProviderKey: boolean;
  webSearchEnabled?: boolean;
  hasTavilyKey?: boolean;
  providerConnections?: ApiConnection[];
  activeProviderConnectionId?: string | null;
  logs: string[];
}

interface ApiConnection {
  id: string;
  name: string;
  providerType?: Exclude<ProviderType, 'unconfigured' | 'mock'>;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
}

interface DesktopRunEventState {
  eventId: string;
  status: string;
  approvalPending: boolean;
}

interface DesktopAutomationEventState {
  eventId: string;
  status: string;
}

interface DesktopRuntimeControlProps {
  runEvents?: DesktopRunEventState[];
  automationRuns?: DesktopAutomationEventState[];
  initialPhase?: RuntimePhase | null;
  settingsRequest?: number;
  providerSettingsRequest?: number;
  onModelsChanged?: (catalog: ModelCatalog) => void;
  onRuntimePhaseChange?: (phase: RuntimePhase | null) => void;
  onBackupRestored?: () => void;
  onDroppedFiles?: (files: File[]) => void | Promise<void>;
  onDropError?: (message: string) => void;
}

const isDesktop = isTauri();
const AUTO_RELOAD_KEY = 'aura:desktop-awaiting-api-ready';
const providerPresets: Record<Exclude<ProviderType, 'unconfigured' | 'mock'>, { label: string; name: string; baseUrl: string; model: string }> = {
  anthropic: { label: 'Claude', name: 'Claude', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-5' },
  deepseek: { label: 'DeepSeek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },
  gemini: { label: 'Gemini', name: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' },
  openai: { label: 'ChatGPT', name: 'ChatGPT', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  local: { label: 'Local model', name: 'Local model', baseUrl: 'http://127.0.0.1:11434/v1', model: 'local-default' },
};

function formatProviderDiscoveryError(diagnostic?: ProviderDiagnostic | null): string {
  if (!diagnostic?.message) {
    return 'Could not connect to this provider. Check the API key and endpoint; your workspace data is unchanged.';
  }
  const baseMessage = diagnostic.message.replace(/\.$/, '');
  const transportSuffix = diagnostic.transport_error_type ? ` (${diagnostic.transport_error_type})` : '';
  return `${baseMessage}${transportSuffix}. Your workspace data is unchanged.`;
}

export function DesktopRuntimeControl({ runEvents = [], automationRuns = [], initialPhase = null, settingsRequest = 0, providerSettingsRequest = 0, onModelsChanged, onRuntimePhaseChange, onBackupRestored, onDroppedFiles, onDropError }: DesktopRuntimeControlProps) {
  const [snapshot, setSnapshot] = useState<RuntimeSnapshot | null>(null);
  const [bridgeUnavailable, setBridgeUnavailable] = useState(false);
  const [open, setOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<'provider' | 'web-search' | 'desktop'>('desktop');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [memoryIndexStatus, setMemoryIndexStatus] = useState('');
  const [provider, setProvider] = useState<ProviderType>('unconfigured');
  const [connectionId, setConnectionId] = useState('__new__');
  const [providerName, setProviderName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [modelCatalog, setModelCatalog] = useState<ModelCatalog>({ providers: [] });
  const [selectedProviderModel, setSelectedProviderModel] = useState('');
  const [providerConnectionStatus, setProviderConnectionStatus] = useState<string | null>(null);
  const [providerKey, setProviderKey] = useState('');
  const [tavilyKey, setTavilyKey] = useState('');
  const [webSearchDraftEnabled, setWebSearchDraftEnabled] = useState<boolean | null>(null);
  const [webSearchStatus, setWebSearchStatus] = useState('');
  const webSearchEnabled = webSearchDraftEnabled ?? !!snapshot?.webSearchEnabled;
  const webSearchDirty = !!tavilyKey.trim() || webSearchEnabled !== !!snapshot?.webSearchEnabled;
  const [closeToTray, setCloseToTray] = useState(true);
  const [autostart, setAutostart] = useState(false);
  const [notifications, setNotifications] = useState(false);
  const [researchMode, setResearchMode] = useState<'offline' | 'live'>('offline');
  const [globalShortcut, setGlobalShortcut] = useState('CommandOrControl+Alt+A');
  const previousReady = useRef(false);
  const previousRunEvents = useRef(new Map<string, { status: string; approvalPending: boolean }>());
  const previousAutomationRuns = useRef(new Map<string, string>());
  const settingsHydrated = useRef(false);

  useEffect(() => {
    if (settingsRequest > 0) { setSettingsSection('desktop'); setOpen(true); }
  }, [settingsRequest]);

  useEffect(() => {
    if (providerSettingsRequest > 0) { setSettingsSection('provider'); setOpen(true); }
  }, [providerSettingsRequest]);

  const notify = useCallback((title: string, body: string) => {
    if (!snapshot?.notifications) return;
    void isPermissionGranted().then((granted) => {
      if (granted) sendNotification({ title, body });
    }).catch(() => {});
  }, [snapshot?.notifications]);

  const refresh = useCallback(async () => {
    const next = await invoke<RuntimeSnapshot>('desktop_status');
    setSnapshot(next);
    if (!settingsHydrated.current) {
      setProvider(next.provider);
      const active = next.providerConnections?.find((item) => item.id === next.activeProviderConnectionId);
      setConnectionId(active?.id ?? '__new__');
      if (active) setProvider(active.providerType ?? next.provider);
      setProviderName(active?.name ?? (next.provider in providerPresets ? providerPresets[next.provider as keyof typeof providerPresets].name : ''));
      setBaseUrl(active?.baseUrl || next.baseUrl || (next.provider in providerPresets ? providerPresets[next.provider as keyof typeof providerPresets].baseUrl : providerPresets.openai.baseUrl));
      setModel(active?.model ?? next.model);
      if (active?.model) setSelectedProviderModel(`${active.providerType ?? 'openai'}:${active.model}`);
      setCloseToTray(next.closeToTray);
      setAutostart(next.autostart);
      setNotifications(next.notifications);
      setResearchMode(next.researchMode ?? 'offline');
      setGlobalShortcut(next.globalShortcut ?? 'CommandOrControl+Alt+A');
      settingsHydrated.current = true;
    }

    if (next.phase === 'ready') {
      if (!previousReady.current && window.sessionStorage.getItem(AUTO_RELOAD_KEY) === '1') {
        window.sessionStorage.removeItem(AUTO_RELOAD_KEY);
        window.location.reload();
      }
      previousReady.current = true;
    } else {
      previousReady.current = false;
    }
    return next;
  }, []);

  useEffect(() => {
    if (!isDesktop) return;
    let active = true;
    let bridgeMisses = 0;
    let timer: number | undefined;
    let unlistenOpen: (() => void) | undefined;
    let unlistenDrop: (() => void) | undefined;
    let unlistenDropRejected: (() => void) | undefined;
    const consumeDroppedFiles = async () => {
      try {
        const dropped = await invoke<DesktopDroppedFilePayload[]>('desktop_consume_dropped_files');
        if (!dropped.length || !active) return;
        await onDroppedFiles?.(dropped.map(toDesktopDroppedFile));
      } catch (cause) {
        if (active) onDropError?.(cause instanceof Error ? cause.message : String(cause));
      }
    };
    const poll = async () => {
      if (!active) return;
      try {
        await refresh();
        bridgeMisses = 0;
        if (active) setBridgeUnavailable(false);
      } catch {
        bridgeMisses += 1;
        if (active && bridgeMisses >= 2) setBridgeUnavailable(true);
      } finally {
        if (active) {
          const delay = Math.min(2_000 * 2 ** bridgeMisses, 10_000);
          timer = window.setTimeout(() => void poll(), delay);
        }
      }
    };
    void poll();
    void listen('desktop:open-settings', () => { setSettingsSection('desktop'); setOpen(true); }).then((unlisten) => {
      unlistenOpen = unlisten;
      if (!active) unlisten();
    });
    void listen('desktop:files-dropped', () => void consumeDroppedFiles()).then((unlisten) => {
      unlistenDrop = unlisten;
      if (!active) unlisten();
      else void consumeDroppedFiles();
    });
    void listen('desktop:file-drop-rejected', () => {
      onDropError?.('Kuractus is still processing earlier dropped files. Try again in a moment.');
    }).then((unlisten) => {
      unlistenDropRejected = unlisten;
      if (!active) unlisten();
    });
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
      unlistenOpen?.();
      unlistenDrop?.();
      unlistenDropRejected?.();
    };
  }, [onDropError, onDroppedFiles, refresh]);

  useEffect(() => {
    if (!isDesktop || !globalShortcut || globalShortcut === 'none') return;
    void register(globalShortcut, (event) => {
      if (event.state !== 'Pressed') return;
      void getCurrentWindow().show();
      void getCurrentWindow().unminimize();
      void getCurrentWindow().setFocus();
    }).catch(() => {});
    return () => {
      void unregister(globalShortcut).catch(() => {});
    };
  }, [globalShortcut]);

  useEffect(() => {
    if (!isDesktop) return;
    const currentRunEvents = new Map(runEvents.map((event) => [event.eventId, { status: event.status, approvalPending: event.approvalPending }]));
    for (const event of runEvents) {
      const previous = previousRunEvents.current.get(event.eventId);
      if (!previous) continue;
      if (event.status === 'waiting_for_approval' && previous.status !== 'waiting_for_approval') {
        notify('Kuractus approval requested', 'Open Kuractus to review the pending approval.');
      } else if (event.approvalPending && !previous.approvalPending && event.status !== 'waiting_for_approval') {
        notify('Kuractus approval requested', 'Open Kuractus to review the pending approval.');
      } else if (event.status === 'completed' && ['running', 'cancellation_requested', 'resuming_routing'].includes(previous.status)) {
        notify('Kuractus run completed', 'A local Kuractus run finished.');
      } else if (event.status === 'failed' && ['running', 'cancellation_requested', 'resuming_routing'].includes(previous.status)) {
        notify('Kuractus run failed', 'Open Kuractus to review the runtime status.');
      }
    }
    previousRunEvents.current = currentRunEvents;

    const currentAutomationRuns = new Map(automationRuns.map((event) => [event.eventId, event.status]));
    for (const event of automationRuns) {
      const previousStatus = previousAutomationRuns.current.get(event.eventId);
      if ((previousStatus === 'queued' || previousStatus === 'running') && event.status !== previousStatus) {
        if (event.status === 'completed') notify('Kuractus automation completed', 'An automation run finished.');
        if (event.status === 'failed') notify('Kuractus automation failed', 'Open Kuractus to review the automation status.');
      }
    }
    previousAutomationRuns.current = currentAutomationRuns;
  }, [automationRuns, notify, runEvents]);

  useEffect(() => {
    if (!open || settingsSection !== 'web-search') {
      setTavilyKey('');
      setWebSearchDraftEnabled(null);
      setWebSearchStatus('');
    }
  }, [open, settingsSection]);

  if (!isDesktop) return null;

  const configureWebSearch = async (removeKey: boolean) => {
    setBusy(true);
    setError(null);
    setWebSearchStatus('');
    try {
      const next = await invoke<RuntimeSnapshot>('desktop_configure_web_search', {
        enabled: !removeKey && webSearchEnabled,
        apiKey: removeKey ? null : tavilyKey.trim() || null,
        removeKey,
      });
      setSnapshot(next);
      setWebSearchDraftEnabled(null);
      setTavilyKey('');
      setWebSearchStatus(removeKey ? 'Tavily key removed. Web Search is disabled.' : 'Web Search settings saved.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      try { await refresh(); } catch { /* Keep the configuration error visible. */ }
    } finally { setBusy(false); }
  };

  const testWebSearch = async () => {
    setBusy(true);
    setError(null);
    setWebSearchStatus('');
    try {
      setApiToken(await invoke<string>('desktop_api_token'));
      const { result_count: count } = await api.testDesktopWebSearch();
      setWebSearchStatus(`Tavily connected. ${count} public search result${count === 1 ? '' : 's'} returned.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setBusy(false); }
  };

  const start = async (restart = false) => {
    setBusy(true);
    setError(null);
    try {
      const token = await invoke<string>('desktop_api_token');
      setApiToken(token);
      setSnapshot(await invoke<RuntimeSnapshot>(restart ? 'desktop_restart' : 'desktop_start'));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      try { await refresh(); } catch { /* Keep the actionable startup error. */ }
    } finally { setBusy(false); }
  };

  const importLegacyPostgres = async () => {
    setBusy(true);
    setError(null);
    setImportError(null);
    try {
      const accepted = await confirm(
        'Kuractus will read the existing PostgreSQL database and create a new SQLite database only if no SQLite database exists. The original PostgreSQL volume, workspace, checkpoints, credentials and settings are preserved. Docker is needed for this one-time import.',
        { title: 'Import existing Kuractus data', kind: 'warning', okLabel: 'Import data' },
      );
      if (!accepted) return;
      window.sessionStorage.setItem(AUTO_RELOAD_KEY, '1');
      const next = await invoke<RuntimeSnapshot>('desktop_import_legacy_postgres');
      setSnapshot(next);
      setApiToken(await invoke<string>('desktop_api_token'));
    } catch (cause) {
      window.sessionStorage.removeItem(AUTO_RELOAD_KEY);
      setImportError(cause instanceof Error ? cause.message : String(cause));
      try { await refresh(); } catch { /* Keep the migration error visible. */ }
    } finally { setBusy(false); }
  };

  const stopLegacyPostgres = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setNotice(await invoke<string>('desktop_stop_legacy_postgres'));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setBusy(false); }
  };

  const stop = async () => {
    setBusy(true);
    setError(null);
    try { setSnapshot(await invoke<RuntimeSnapshot>('desktop_stop')); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  const reindexMemories = async () => {
    setBusy(true);
    setError(null);
    setMemoryIndexStatus('Reindexing with the local model…');
    try {
      let updated = 0;
      let remaining: number;
      do {
        const result = await api.reindexLocalMemories();
        updated += result.updated;
        remaining = result.remaining;
        setMemoryIndexStatus(`Updated ${updated} memories. ${remaining} remaining.`);
        if (!result.updated) break;
      } while (remaining > 0);
    } catch (failure) {
      setMemoryIndexStatus('');
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  const createBackup = async () => {
    setBusy(true);
    setError(null);
    window.sessionStorage.setItem(AUTO_RELOAD_KEY, '1');
    try {
      await migrateDesktopLibrary();
      setSnapshot(await invoke<RuntimeSnapshot>('desktop_create_backup'));
    } catch (cause) {
      window.sessionStorage.removeItem(AUTO_RELOAD_KEY);
      setError(cause instanceof Error ? cause.message : String(cause));
      try { await refresh(); } catch { /* Keep the backup error visible. */ }
    } finally { setBusy(false); }
  };

  const restoreBackup = async () => {
    setBusy(true);
    setError(null);
    try {
      const accepted = await confirm(
        'Restoring replaces the Kuractus database, workspace files, imported Library copies, and checkpoints. Kuractus saves a safety backup or keeps the previous files in a recovery folder. Continue?',
        { title: 'Restore Kuractus Desktop backup', kind: 'warning' },
      );
      if (!accepted) return;
      const restored = await invoke<RuntimeSnapshot | null>('desktop_restore_backup');
      if (!restored) return;
      setSnapshot(restored);
      onBackupRestored?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      try { await refresh(); } catch { /* Keep the restore error visible. */ }
    } finally { setBusy(false); }
  };

  const saveSettings = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (autostart) await enableAutostart(); else await disableAutostart();
      if (notifications) {
        const granted = await isPermissionGranted();
        if (!granted && await requestPermission() !== 'granted') throw new Error('Allow Kuractus notifications in Windows Settings to enable this option.');
      }
      const next = await invoke<RuntimeSnapshot>('desktop_save_windows_preferences', {
        closeToTray,
        autostart,
        notifications,
        globalShortcut,
        researchMode,
      });
      setSnapshot(next);
      if (notifications) {
        const granted = await isPermissionGranted();
        if (granted) sendNotification({ title: 'Kuractus', body: 'Kuractus Desktop notifications are enabled.' });
      }
    } catch (cause) {
      try { if (snapshot?.autostart) await enableAutostart(); else await disableAutostart(); } catch { /* Keep the settings error visible. */ }
      setError(cause instanceof Error ? cause.message : String(cause));
      try { await refresh(); } catch { /* Keep the settings error visible. */ }
    } finally { setBusy(false); }
  };

  const selectConnection = (id: string) => {
    setConnectionId(id);
    setProviderKey('');
    const connection = snapshot?.providerConnections?.find((item) => item.id === id);
    if (!connection) {
      const preset = providerPresets[provider in providerPresets ? provider as keyof typeof providerPresets : 'openai'];
      setProviderName(preset.name);
      setBaseUrl(preset.baseUrl);
      setModel(preset.model);
      setSelectedProviderModel('');
      return;
    }
    const connectionType = connection.providerType ?? 'openai';
    setProvider(connectionType);
    setProviderName(connection.name);
    setBaseUrl(connection.baseUrl);
    setModel(connection.model);
    setSelectedProviderModel(`${connectionType}:${connection.model}`);
  };

  const saveProviderConnection = async (
    activate: boolean,
    bootstrapModel = false,
    overrides: { connectionId?: string; model?: string } = {},
  ): Promise<string | null> => {
    if (provider === 'unconfigured' || provider === 'mock') {
      setError('Choose Claude, Gemini, ChatGPT, or Local before saving a named provider.');
      return null;
    }
    const providerPreset = providerPresets[provider];
    const modelPrefix = `${provider}:`;
    const selectedModelId = selectedProviderModel.startsWith(modelPrefix) ? selectedProviderModel.slice(modelPrefix.length) : '';
    const targetName = providerName.trim() || providerPreset.name;
    const targetBaseUrl = baseUrl.trim() || providerPreset.baseUrl;
    const targetModel = overrides.model || selectedModelId || model.trim() || (bootstrapModel ? providerPreset.model : '');
    if (!targetModel) {
      setError('Connect first, then choose one of the models returned by your provider.');
      return null;
    }
    const id = overrides.connectionId ?? (connectionId === '__new__'
      ? globalThis.crypto?.randomUUID?.().replace(/-/g, '') ?? `api-${Date.now()}`
      : connectionId);
    setBusy(true);
    setError(null);
    try {
      const next = await invoke<RuntimeSnapshot>('desktop_save_provider_connection', {
        connectionId: id,
        name: targetName,
        providerType: provider,
        baseUrl: targetBaseUrl,
        model: targetModel,
        providerApiKey: providerKey.trim() || null,
        activate,
      });
      setSnapshot(next);
      setConnectionId(id);
      setProviderName(targetName);
      setBaseUrl(targetBaseUrl);
      setModel(targetModel);
      if (activate) {
        setProvider(provider);
        setApiToken(await invoke<string>('desktop_api_token'));
      }
      setProviderKey('');
      return id;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      try { await refresh(); } catch { /* Keep the connection error visible. */ }
      return null;
    } finally { setBusy(false); }
  };

  const discoverModels = async () => {
    setBusy(true);
    setError(null);
    setProviderConnectionStatus('Checking connected providers…');
    try {
      const nextCatalog = await api.refreshModels();
      setModelCatalog(nextCatalog);
      onModelsChanged?.(nextCatalog);
      const available = nextCatalog.providers.reduce((count, item) => count + (item.available ? item.models.length : 0), 0);
      setProviderConnectionStatus(available ? `${available} available models found.` : 'No models are available yet. Connect a provider or start a local model service.');
      return nextCatalog;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setProviderConnectionStatus(null);
      setError(`Could not discover models. ${message}`);
      return null;
    } finally { setBusy(false); }
  };

  const connectAndDiscover = async () => {
    setProviderConnectionStatus('Connecting and checking model access…');
    setError(null);
    if (provider === 'unconfigured') {
      await discoverModels();
      return;
    }
    if (provider === 'mock') {
      setBusy(true);
      try {
        const next = await invoke<RuntimeSnapshot>('desktop_set_provider_mode', { provider: 'mock' });
        setSnapshot(next);
        setApiToken(await invoke<string>('desktop_api_token'));
        const nextCatalog = await api.refreshModels();
        setModelCatalog(nextCatalog);
        onModelsChanged?.(nextCatalog);
        setSelectedProviderModel('mock:mock-default');
        setProviderConnectionStatus('Demo mode is connected. Replies are simulated; this is not a live AI model.');
      } catch (cause) {
        setProviderConnectionStatus(null);
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally { setBusy(false); }
      return;
    }

    const savedConnectionId = await saveProviderConnection(true, true);
    if (!savedConnectionId) { setProviderConnectionStatus(null); return; }
    setBusy(true);
    try {
      const nextCatalog = await api.refreshModels();
      setModelCatalog(nextCatalog);
      onModelsChanged?.(nextCatalog);
      const providerEntry = nextCatalog.providers.find((item) => item.id === provider);
      const connected = providerEntry?.available ? providerEntry : undefined;
      if (!connected?.models.length) {
        setProviderConnectionStatus(null);
        setError(formatProviderDiscoveryError(providerEntry?.diagnostic));
        return;
      }
      const nextChoice = `${provider}:${connected.models[0].id}`;
      setSelectedProviderModel(nextChoice);
      setModel(connected.models[0].id);
      if (!await saveProviderConnection(true, false, { connectionId: savedConnectionId, model: connected.models[0].id })) {
        setProviderConnectionStatus(null);
        return;
      }
      setProviderConnectionStatus(`${connected.models.length} models discovered. Choose one to use in conversations.`);
    } catch (cause) {
      setProviderConnectionStatus(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setBusy(false); }
  };

  const forgetSelectedApiKey = async () => {
    if (connectionId === '__new__') return;
    setBusy(true);
    setError(null);
    try {
      setSnapshot(await invoke<RuntimeSnapshot>('desktop_forget_provider_key', { connectionId }));
      setProviderKey('');
      setError('The saved key for this API was removed from Windows Credential Manager.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setBusy(false); }
  };

  const phase = bridgeUnavailable ? 'reconnecting' : snapshot?.phase ?? initialPhase ?? 'starting';
  const phaseLabel = phase === 'ready' ? 'Connected' : phase === 'starting' ? 'Starting' : phase === 'stopping' ? 'Stopping' : phase === 'reconnecting' ? 'Reconnecting' : phase === 'degraded' ? 'Degraded' : phase === 'error' ? 'Needs attention' : 'Stopped';
  const StatusIcon = ['error', 'degraded', 'reconnecting'].includes(phase) ? CircleAlert : phase === 'ready' ? Activity : Database;
  const restartRuntime = !snapshot?.legacyDataDetected && ['ready', 'reconnecting', 'degraded'].includes(phase);

  useEffect(() => { onRuntimePhaseChange?.(isDesktop ? phase : null); }, [onRuntimePhaseChange, phase]);

  return (
    <>
      {open && typeof document !== 'undefined' ? createPortal(
        <div className="desktop-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setOpen(false); }}>
          <section className="desktop-panel" role="dialog" aria-modal="true" aria-labelledby="desktop-runtime-title">
            <header className="desktop-panel__header">
              <div><span className="eyebrow">KURACTUS SETTINGS</span><h2 id="desktop-runtime-title">{settingsSection === 'provider' ? 'AI Provider' : settingsSection === 'web-search' ? 'Web Search' : 'Desktop Settings'}</h2><p>{settingsSection === 'provider' ? 'Connect a model provider for your conversations.' : settingsSection === 'web-search' ? 'Configure Tavily for public web queries.' : 'Runtime and Windows app behavior.'}</p></div>
              <button className="icon-button" type="button" aria-label="Close desktop settings" onClick={() => setOpen(false)}><X size={17} /></button>
            </header>
            <nav className="desktop-settings-tabs" role="tablist" aria-label="Kuractus settings">
              <button type="button" role="tab" aria-selected={settingsSection === 'provider'} className={settingsSection === 'provider' ? 'is-active' : ''} onClick={() => setSettingsSection('provider')}>AI Provider</button>
              <button type="button" role="tab" aria-selected={settingsSection === 'web-search'} className={settingsSection === 'web-search' ? 'is-active' : ''} onClick={() => { setError(null); setSettingsSection('web-search'); }}>Web Search</button>
              <button type="button" role="tab" aria-selected={settingsSection === 'desktop'} className={settingsSection === 'desktop' ? 'is-active' : ''} onClick={() => setSettingsSection('desktop')}>Desktop</button>
            </nav>
            {error ? <div className="desktop-panel-error" role="alert"><CircleAlert size={15} /><span>{error}</span></div> : null}
            {notice ? <p role="status">{notice}</p> : null}
            {settingsSection === 'desktop' ? <>
            <div className={`desktop-runtime-summary desktop-runtime-summary--${phase}`}>
              <div><span className="desktop-runtime-summary__icon"><StatusIcon size={18} /></span><span><strong>{phaseLabel}</strong><small>{bridgeUnavailable ? 'Kuractus is retrying the desktop connection.' : snapshot?.message ?? 'Checking the local runtime…'}</small></span></div>
            </div>
            <div className="desktop-runtime-actions">
              <button className="primary-soft-button" type="button" disabled={busy || phase === 'starting' || phase === 'stopping' || snapshot?.legacyDataDetected} onClick={() => void start(restartRuntime)}>{busy || phase === 'starting' ? <RefreshCw size={15} className="desktop-spin" /> : <Activity size={15} />}{restartRuntime ? 'Restart runtime' : 'Start runtime'}</button>
              <button className="secondary-button" type="button" disabled={busy || snapshot?.legacyDataDetected || !['ready', 'reconnecting', 'degraded', 'error'].includes(phase)} onClick={() => void stop()}><Power size={14} /> Stop and preserve data</button>
            </div>
            <div className="desktop-backup-actions">
              <button className="secondary-button" type="button" disabled={busy || phase !== 'ready'} onClick={() => void createBackup()}><Archive size={14} /> Create local backup</button>
              <button className="secondary-button" type="button" disabled={busy || phase === 'starting' || phase === 'stopping'} onClick={() => void restoreBackup()}><FolderSync size={14} /> Restore backup</button>
              <button className="secondary-button" type="button" disabled={busy || phase !== 'ready'} onClick={() => void reindexMemories()}><Database size={14} /> Reindex semantic memory</button>
              <small>Includes the SQLite database, checkpoints, workspace files and settings. Windows Credential Manager secrets are excluded.</small>
            </div>
            {snapshot?.legacyDataDetected ? (
              <div className="desktop-prerequisite desktop-import">
                <p>{snapshot.message} Docker is needed for this one-time import only.</p>
                <button className="primary-soft-button" type="button" disabled={busy} onClick={() => void importLegacyPostgres()}>
                  <Database size={14} /> {busy ? 'Please wait…' : 'Import existing data'}
                </button>
              </div>
            ) : null}
            {importError ? <div className="desktop-panel-error" role="alert"><CircleAlert size={15} /><span>{importError}</span></div> : null}
            {snapshot?.legacyImportCompleted ? <div className="desktop-prerequisite"><p>SQLite import completed and verified. The original PostgreSQL volume is preserved. Once you have confirmed Kuractus starts from SQLite, you can stop its container.</p><button className="secondary-button" type="button" disabled={busy} onClick={() => void stopLegacyPostgres()}><Power size={14} /> Stop legacy PostgreSQL</button></div> : null}
            {memoryIndexStatus ? <p role="status">{memoryIndexStatus}</p> : null}
            <details className="desktop-log-disclosure"><summary>Runtime log</summary><pre>{snapshot?.logs.length ? snapshot.logs.join('\n') : 'No runtime log entries yet.'}</pre></details>
            </> : null}
            {settingsSection === 'web-search' ? (
              <form className="desktop-settings-form" onSubmit={(event) => { event.preventDefault(); void configureWebSearch(false); }}>
                <div className="desktop-settings-section desktop-settings-section--toggles">
                  <label>
                    <span><strong>Enable Tavily Web Search</strong><small>Eligible public queries require approval. Local-only chats cannot use Web Search.</small></span>
                    <input type="checkbox" checked={webSearchEnabled} disabled={busy} onChange={(event) => { setWebSearchDraftEnabled(event.target.checked); setWebSearchStatus(''); }} />
                  </label>
                </div>
                <label className="desktop-field">
                  <span>Tavily API key</span>
                  <input type="password" autoComplete="new-password" maxLength={4096} disabled={busy} value={tavilyKey} onChange={(event) => { setTavilyKey(event.target.value); setWebSearchStatus(''); }} />
                </label>
                <p>{snapshot?.hasTavilyKey ? 'Key saved in Windows Credential Manager.' : 'No Tavily key saved.'}</p>
                <div className="desktop-api-connections__actions">
                  <button className="primary-soft-button" type="submit" disabled={busy || !webSearchDirty || (webSearchEnabled && !tavilyKey.trim() && !snapshot?.hasTavilyKey)}>Save Web Search settings</button>
                  <button className="secondary-button" type="button" title={phase !== 'ready' ? 'Start the runtime first' : 'Run one public test query'} disabled={busy || webSearchDirty || !snapshot?.webSearchEnabled || !snapshot.hasTavilyKey || phase !== 'ready'} onClick={() => void testWebSearch()}>Test Connection</button>
                  <button className="secondary-button" type="button" disabled={busy || !snapshot?.hasTavilyKey} onClick={() => void configureWebSearch(true)}>Remove Key</button>
                </div>
                {webSearchStatus ? <p role="status">{webSearchStatus}</p> : null}
              </form>
            ) : <form className="desktop-settings-form" onSubmit={(event) => { if (settingsSection === 'provider') event.preventDefault(); else void saveSettings(event); }}>
              {settingsSection === 'provider' ? <div className="desktop-settings-section desktop-provider-setup">
                <div><strong>AI providers</strong><small>Save several named connections. Keys stay in Windows Credential Manager; select the one you want to use.</small></div>
                <label className="desktop-field"><span>Saved provider</span><select value={connectionId} onChange={(event) => selectConnection(event.target.value)}><option value="__new__">Add a provider…</option>{(snapshot?.providerConnections ?? []).map((connection) => { const connectionType = connection.providerType ?? 'openai'; return <option key={connection.id} value={connection.id}>{connection.name} · {providerPresets[connectionType]?.label ?? connectionType}{connection.id === snapshot?.activeProviderConnectionId ? ' · active' : ''}{connection.hasApiKey ? ' · key saved' : ''}</option>; })}</select></label>
                <label className="desktop-field"><span>Provider type</span><select value={provider} onChange={(event) => {
                  const nextProvider = event.target.value as ProviderType;
                  setProvider(nextProvider);
                  setConnectionId('__new__');
                  setProviderConnectionStatus(null);
                  if (nextProvider in providerPresets) {
                    const preset = providerPresets[nextProvider as keyof typeof providerPresets];
                    setProviderName(preset.name);
                    setBaseUrl(preset.baseUrl);
                    setModel(preset.model);
                    setSelectedProviderModel('');
                  }
                }}><option value="anthropic">Claude</option><option value="gemini">Gemini</option><option value="deepseek">DeepSeek</option><option value="openai">ChatGPT</option><option value="local">Local</option><option value="unconfigured">Discover Ollama / LM Studio</option><option value="mock">Demo mode · simulated</option></select></label>
                {provider !== 'unconfigured' && provider !== 'mock' ? <>
                  <label className="desktop-field"><span>Name</span><input value={providerName} onChange={(event) => setProviderName(event.target.value)} placeholder={providerPresets[provider].name} autoComplete="off" /></label>
                  <label className="desktop-field"><span>{provider === 'local' ? 'Local API endpoint' : 'API endpoint'}</span><input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder={providerPresets[provider].baseUrl} autoComplete="url" /></label>
                  {provider !== 'local' ? <label className="desktop-field"><span>API key {snapshot?.providerConnections?.find((item) => item.id === connectionId)?.hasApiKey ? '· saved key available' : ''}</span><input type="password" value={providerKey} onChange={(event) => setProviderKey(event.target.value)} placeholder={snapshot?.providerConnections?.find((item) => item.id === connectionId)?.hasApiKey ? 'Leave blank to keep the saved key' : `Paste your ${providerPresets[provider].label} API key`} autoComplete="new-password" /></label> : <p className="desktop-prerequisite">Local providers do not need a cloud API key. Start Ollama or LM Studio first.</p>}
                  <div className="desktop-api-connections__actions"><button className="secondary-button" type="button" disabled={busy || !providerName.trim()} onClick={() => void saveProviderConnection(false)}>Save provider</button><button className="primary-soft-button" type="button" disabled={busy || (provider !== 'local' && !providerKey.trim() && !snapshot?.providerConnections?.find((item) => item.id === connectionId)?.hasApiKey)} onClick={() => void connectAndDiscover()}>{busy ? 'Connecting…' : 'Connect and discover models'}</button></div>
                  {snapshot?.providerConnections?.find((item) => item.id === connectionId)?.hasApiKey ? <button className="desktop-text-button" type="button" disabled={busy} onClick={() => void forgetSelectedApiKey()}>Remove saved API key</button> : null}
                  {modelCatalog.providers.find((item) => item.id === provider && item.available)?.models.length ? <div className="desktop-provider-model-actions">
                    <CustomSelect ariaLabel="Provider model" label="Available models" value={selectedProviderModel || `${provider}:${modelCatalog.providers.find((item) => item.id === provider)?.models[0]?.id ?? ''}`} options={modelCatalog.providers.find((item) => item.id === provider)!.models.map((item) => ({ value: `${provider}:${item.id}`, label: friendlyModelName(item.label || item.id) }))} onChange={(value) => { setSelectedProviderModel(value); setModel(value.slice(`${provider}:`.length)); }} />
                    <button className="secondary-button" type="button" disabled={busy || !selectedProviderModel} onClick={() => void saveProviderConnection(true)}>Use selected model</button>
                  </div> : null}
                </> : <button className="primary-soft-button" type="button" disabled={busy} onClick={() => void connectAndDiscover()}>{busy ? 'Checking…' : provider === 'mock' ? 'Use demo mode' : 'Discover local models'}</button>}
                {providerConnectionStatus ? <p className="desktop-provider-status" role="status">{providerConnectionStatus}</p> : null}
              </div>
              : <>
              {notifications ? <button className="desktop-text-button" type="button" onClick={() => notify('Kuractus Desktop test', 'Desktop notifications are working.')}>Send test notification</button> : null}
              <div className="desktop-settings-section desktop-settings-section--toggles">
                <label><span><strong>Close to tray</strong><small>Closing the window keeps the runtime running.</small></span><input type="checkbox" checked={closeToTray} onChange={(event) => setCloseToTray(event.target.checked)} /></label>
                <label><span><strong>Start with Windows</strong><small>Disabled by default.</small></span><input type="checkbox" checked={autostart} onChange={(event) => setAutostart(event.target.checked)} /></label>
                <label><span><strong>Desktop notifications</strong><small>Uses generic text; no chat content is included.</small></span><input type="checkbox" checked={notifications} onChange={(event) => setNotifications(event.target.checked)} /></label>
                <label><span><strong>Global shortcut</strong><small>Show the Kuractus window.</small></span><select value={globalShortcut} onChange={(event) => setGlobalShortcut(event.target.value)}><option value="CommandOrControl+Alt+A">Ctrl + Alt + A</option><option value="CommandOrControl+Shift+A">Ctrl + Shift + A</option><option value="none">Disabled</option></select></label>
                <label><span><strong>Research sources</strong><small>Live research sends allowed queries to Semantic Scholar, arXiv and Crossref.</small></span><select aria-label="Research sources" value={researchMode} onChange={(event) => setResearchMode(event.target.value === 'live' ? 'live' : 'offline')}><option value="offline">Offline workspace context</option><option value="live">Live scholarly search</option></select></label>
              </div>
              <footer className="desktop-panel__footer"><span><Cog size={14} /> PostgreSQL data stays in its existing Docker volume.</span><button className="primary-button" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save desktop settings'}</button></footer>
              </>}
            </form>}
          </section>
        </div>,
        document.body,
      ) : null}
    </>
  );
}
