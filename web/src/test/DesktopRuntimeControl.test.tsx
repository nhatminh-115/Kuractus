import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { confirm } from '@tauri-apps/plugin-dialog';
import { api } from '../services/api';
import type { ModelCatalog } from '../types';

const desktop = vi.hoisted(() => ({
  invoke: vi.fn(),
  register: vi.fn(),
  unregister: vi.fn(),
  listen: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => desktop.invoke(...args),
  isTauri: () => true,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: (...args: unknown[]) => desktop.listen(...args) }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ show: vi.fn(), unminimize: vi.fn(), setFocus: vi.fn() }),
}));
vi.mock('@tauri-apps/plugin-autostart', () => ({ disable: vi.fn(), enable: vi.fn() }));
vi.mock('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: vi.fn().mockResolvedValue(true),
  requestPermission: vi.fn().mockResolvedValue('granted'),
  sendNotification: vi.fn(),
}));
vi.mock('@tauri-apps/plugin-global-shortcut', () => ({
  register: (...args: unknown[]) => desktop.register(...args),
  unregister: (...args: unknown[]) => desktop.unregister(...args),
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({ confirm: vi.fn().mockResolvedValue(true) }));

import { DesktopRuntimeControl } from '../components/global/DesktopRuntimeControl';

const runtimeSnapshot = {
  phase: 'ready',
  message: 'Runtime ready',
  apiUrl: 'http://127.0.0.1:17890',
  legacyDataDetected: false,
  legacyImportCompleted: false,
  provider: 'unconfigured',
  baseUrl: 'https://api.openai.com/v1',
  model: '',
  closeToTray: true,
  autostart: false,
  notifications: false,
  globalShortcut: 'CommandOrControl+Alt+A',
  hasProviderKey: false,
  logs: [],
};

describe('DesktopRuntimeControl settings', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    window.sessionStorage.clear();
    desktop.listen.mockResolvedValue(() => {});
    desktop.register.mockResolvedValue(undefined);
    desktop.unregister.mockResolvedValue(undefined);
    desktop.invoke.mockImplementation(async (command: string) => {
      if (command === 'desktop_status' || command === 'desktop_save_windows_preferences' || command === 'desktop_restart' || command === 'desktop_set_provider_mode') return runtimeSnapshot;
      if (command === 'desktop_api_token') return 'test-token';
      throw new Error(`Unexpected desktop command: ${command}`);
    });
  });

  it('offers the DeepSeek endpoint and credential field', async () => {
    render(<DesktopRuntimeControl providerSettingsRequest={1} />);
    await screen.findByRole('dialog', { name: 'AI Provider' });
    fireEvent.change(screen.getByLabelText('Provider type'), { target: { value: 'deepseek' } });
    expect(screen.getByLabelText('API endpoint')).toHaveValue('https://api.deepseek.com');
    expect(screen.getByPlaceholderText('Paste your DeepSeek API key')).toHaveAttribute('type', 'password');
  });

  it('saves, tests, disables and removes Tavily credentials using status booleans', async () => {
    const testConnection = vi.spyOn(api, 'testDesktopWebSearch').mockResolvedValue({ success: true, result_count: 1 });
    let state = { ...runtimeSnapshot, webSearchEnabled: false, hasTavilyKey: false };
    desktop.invoke.mockImplementation(async (command: string, args) => {
      if (command === 'desktop_status') return state;
      if (command === 'desktop_api_token') return 'test-token';
      if (command === 'desktop_configure_web_search') {
        state = { ...state, webSearchEnabled: args.enabled, hasTavilyKey: !args.removeKey && (!!args.apiKey || state.hasTavilyKey) };
        return state;
      }
      throw new Error(`Unexpected desktop command: ${command}`);
    });
    render(<DesktopRuntimeControl settingsRequest={1} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Web Search' }));
    const toggle = screen.getByRole('checkbox', { name: /Enable Tavily Web Search/ });
    const key = screen.getByLabelText('Tavily API key');
    const save = screen.getByRole('button', { name: 'Save Web Search settings' });
    const test = screen.getByRole('button', { name: 'Test Connection' });
    fireEvent.click(toggle);
    expect(save).toBeDisabled();
    fireEvent.change(key, { target: { value: 'mock-key' } });
    fireEvent.click(save);
    await screen.findByText('Key saved in Windows Credential Manager.');
    expect(desktop.invoke).toHaveBeenCalledWith('desktop_configure_web_search', { enabled: true, apiKey: 'mock-key', removeKey: false });
    expect(key).toHaveValue('');
    fireEvent.click(test);
    await screen.findByText('Tavily connected. 1 public search result returned.');
    expect(testConnection).toHaveBeenCalledOnce();

    fireEvent.click(toggle);
    fireEvent.click(save);
    await waitFor(() => expect(desktop.invoke).toHaveBeenCalledWith('desktop_configure_web_search', { enabled: false, apiKey: null, removeKey: false }));
    await waitFor(() => expect(save).toBeDisabled());
    expect(test).toBeDisabled();
    expect(screen.getByText('Key saved in Windows Credential Manager.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Remove Key' }));
    await screen.findByText('No Tavily key saved.');
    expect(desktop.invoke).toHaveBeenCalledWith('desktop_configure_web_search', { enabled: false, apiKey: null, removeKey: true });
    expect(key).toHaveValue('');
  });

  it('uses the restart command when the runtime is already ready', async () => {
    render(<DesktopRuntimeControl settingsRequest={1} />);
    await waitFor(() => expect(desktop.invoke).toHaveBeenCalledWith('desktop_status'));

    await screen.findByRole('dialog', { name: 'Desktop Settings' });
    fireEvent.click(screen.getByRole('button', { name: 'Restart runtime' }));

    await waitFor(() => expect(desktop.invoke).toHaveBeenCalledWith('desktop_restart'));
  });

  it('offers an explicit one-time import when legacy PostgreSQL data is detected', async () => {
    vi.mocked(confirm).mockResolvedValue(true);
    desktop.invoke.mockImplementation(async (command: string) => {
      if (command === 'desktop_status') return { ...runtimeSnapshot, phase: 'degraded', legacyDataDetected: true };
      if (command === 'desktop_import_legacy_postgres') return { ...runtimeSnapshot, phase: 'ready', legacyDataDetected: false };
      if (command === 'desktop_api_token') return 'test-token';
      throw new Error(`Unexpected desktop command: ${command}`);
    });
    render(<DesktopRuntimeControl settingsRequest={1} />);
    await screen.findByRole('button', { name: 'Import existing data' });
    fireEvent.click(screen.getByRole('button', { name: 'Import existing data' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    await waitFor(() => expect(desktop.invoke).toHaveBeenCalledWith('desktop_import_legacy_postgres'));
    await waitFor(() => expect(screen.getByText(/Runtime ready/)).toBeInTheDocument());
  });

  it('keeps migration-required state actionable and disables runtime restart until import', async () => {
    desktop.invoke.mockImplementation(async (command: string) => {
      if (command === 'desktop_status') return {
        ...runtimeSnapshot,
        phase: 'degraded',
        legacyDataDetected: true,
        message: 'The SQLite database is missing. Import existing data first.',
      };
      if (command === 'desktop_api_token') return 'test-token';
      throw new Error(`Unexpected desktop command: ${command}`);
    });
    render(<DesktopRuntimeControl settingsRequest={1} />);

    const importButton = await screen.findByRole('button', { name: 'Import existing data' });
    expect(importButton).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Start runtime' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stop and preserve data' })).toBeDisabled();
    expect(screen.getByText('The SQLite database is missing. Import existing data first.', { exact: true })).toBeInTheDocument();
    expect(desktop.invoke).not.toHaveBeenCalledWith('desktop_restart');
  });

  it('shows a confirmation error and lets you retry without starting import', async () => {
    vi.mocked(confirm).mockRejectedValueOnce(new Error('Could not open the confirmation dialog.'));
    desktop.invoke.mockImplementation(async (command: string) => {
      if (command === 'desktop_status') return { ...runtimeSnapshot, phase: 'degraded', legacyDataDetected: true };
      if (command === 'desktop_api_token') return 'test-token';
      throw new Error(`Unexpected desktop command: ${command}`);
    });
    render(<DesktopRuntimeControl settingsRequest={1} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Import existing data' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open the confirmation dialog.');
    expect(screen.getByRole('button', { name: 'Import existing data' })).toBeEnabled();
    expect(desktop.invoke).not.toHaveBeenCalledWith('desktop_import_legacy_postgres');
  });

  it('offers an explicit stop action after the verified SQLite import', async () => {
    desktop.invoke.mockImplementation(async (command: string) => {
      if (command === 'desktop_status') return { ...runtimeSnapshot, legacyImportCompleted: true };
      if (command === 'desktop_stop_legacy_postgres') return 'Legacy PostgreSQL is stopped.';
      if (command === 'desktop_api_token') return 'test-token';
      throw new Error(`Unexpected desktop command: ${command}`);
    });
    render(<DesktopRuntimeControl settingsRequest={1} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Stop legacy PostgreSQL' }));

    await waitFor(() => expect(desktop.invoke).toHaveBeenCalledWith('desktop_stop_legacy_postgres'));
    expect(await screen.findByRole('status')).toHaveTextContent('Legacy PostgreSQL is stopped.');
  });

  it('invalidates workspace caches only for a completed restore, not a canceled file picker', async () => {
    vi.mocked(confirm).mockResolvedValue(true);
    const onBackupRestored = vi.fn();
    let restoreAttempts = 0;
    desktop.invoke.mockImplementation(async (command: string) => {
      if (command === 'desktop_status') return runtimeSnapshot;
      if (command === 'desktop_restore_backup') return ++restoreAttempts === 1 ? null : runtimeSnapshot;
      throw new Error(`Unexpected desktop command: ${command}`);
    });
    render(<DesktopRuntimeControl settingsRequest={1} onBackupRestored={onBackupRestored} />);
    const restore = await screen.findByRole('button', { name: 'Restore backup' });
    fireEvent.click(restore);
    await waitFor(() => {
      expect(restoreAttempts).toBe(1);
      expect(restore).toBeEnabled();
    });
    expect(onBackupRestored).not.toHaveBeenCalled();
    fireEvent.click(restore);
    await waitFor(() => expect(onBackupRestored).toHaveBeenCalledOnce());
  });

  it('saves unrelated settings without unregistering and registering the unchanged global shortcut', async () => {
    const view = render(<DesktopRuntimeControl settingsRequest={1} />);
    await waitFor(() => expect(desktop.register).toHaveBeenCalledTimes(1));

    await screen.findByRole('dialog', { name: 'Desktop Settings' });
    fireEvent.click(screen.getByRole('checkbox', { name: /Close to tray/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save desktop settings' }));

    await waitFor(() => expect(desktop.invoke).toHaveBeenCalledWith('desktop_save_windows_preferences', expect.objectContaining({
      closeToTray: false,
      autostart: false,
      notifications: false,
      globalShortcut: 'CommandOrControl+Alt+A',
    })));
    expect(desktop.invoke).not.toHaveBeenCalledWith('desktop_restart');
    expect(desktop.invoke).not.toHaveBeenCalledWith('desktop_stop');
    expect(desktop.unregister).not.toHaveBeenCalled();
    expect(desktop.register).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close desktop settings' }));
    expect(desktop.invoke).not.toHaveBeenCalledWith('desktop_stop');
    view.unmount();
  });

  it('does not open a settings dialog on startup and opens directly to AI Provider when requested', async () => {
    const view = render(<DesktopRuntimeControl />);
    await waitFor(() => expect(desktop.invoke).toHaveBeenCalledWith('desktop_status'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    view.unmount();

    render(<DesktopRuntimeControl providerSettingsRequest={1} />);
    const providerDialog = await screen.findByRole('dialog', { name: /AI Provider/ });
    expect(providerDialog).toBeInTheDocument();
    expect(providerDialog.parentElement?.parentElement).toBe(document.body);
    expect(screen.getByRole('tab', { name: 'AI Provider' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/Save several named connections/)).toBeInTheDocument();
    expect(screen.queryByText(/127\.0\.0\.1:17890/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop and preserve data' })).not.toBeInTheDocument();
  });

  it('connects with a secure key, discovers real models, and activates the model the user selects', async () => {
    const discovered: ModelCatalog = { providers: [{
      id: 'openai', label: 'OpenAI', kind: 'cloud', available: true, base_url: 'https://api.openai.com/v1', privacy_status: 'cloud',
      models: [
        { id: 'gpt-4o-2024-11-20', label: 'gpt-4o-2024-11-20', capabilities: ['general'], tool_support: 'supported', reasoning_support: 'fixed_by_model' },
        { id: 'gpt-4o-mini', label: 'gpt-4o-mini', capabilities: ['general'], tool_support: 'supported', reasoning_support: 'fixed_by_model' },
      ],
    }] };
    vi.spyOn(api, 'refreshModels').mockResolvedValue(discovered);
    desktop.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'desktop_status') return runtimeSnapshot;
      if (command === 'desktop_save_provider_connection') {
        const id = String(args?.connectionId);
        return { ...runtimeSnapshot, provider: 'openai', activeProviderConnectionId: id, providerConnections: [{ id, name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: String(args?.model), hasApiKey: true }] };
      }
      if (command === 'desktop_api_token') return 'test-token';
      throw new Error(`Unexpected desktop command: ${command}`);
    });
    const onModelsChanged = vi.fn();
    render(<DesktopRuntimeControl providerSettingsRequest={1} onModelsChanged={onModelsChanged} />);
    await screen.findByRole('dialog', { name: /AI Provider/ });
    fireEvent.change(screen.getByLabelText('Provider type'), { target: { value: 'openai' } });
    fireEvent.change(screen.getByPlaceholderText('Paste your ChatGPT API key'), { target: { value: 'sk-private-test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect and discover models' }));

    await waitFor(() => expect(api.refreshModels).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByText('2 models discovered. Choose one to use in conversations.')).toBeInTheDocument());
    expect(desktop.invoke).toHaveBeenCalledWith('desktop_save_provider_connection', expect.objectContaining({
      name: 'ChatGPT',
      model: 'gpt-4o-mini',
      providerType: 'openai',
      providerApiKey: 'sk-private-test',
      activate: true,
    }));
    expect(screen.getByRole('button', { name: 'Provider model' })).toHaveTextContent('GPT-4o · Nov 2024');
    expect(screen.queryByText('gpt-4o-2024-11-20')).not.toBeInTheDocument();
    expect(screen.queryByText('sk-private-test')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Provider model' }));
    fireEvent.click(screen.getByRole('option', { name: 'GPT-4o mini' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use selected model' }));
    const firstConnectionId = String((desktop.invoke.mock.calls.find(([command]) => command === 'desktop_save_provider_connection')?.[1] as Record<string, unknown>)?.connectionId);
    await waitFor(() => expect(desktop.invoke).toHaveBeenCalledWith('desktop_save_provider_connection', expect.objectContaining({
      connectionId: firstConnectionId,
      model: 'gpt-4o-mini',
      activate: true,
    })));
    expect(onModelsChanged).toHaveBeenCalledWith(discovered);
  });

  it('does not present a rejected provider key as a connected model or expose the key in errors', async () => {
    vi.spyOn(api, 'refreshModels').mockResolvedValue({ providers: [{
      id: 'openai', label: 'OpenAI', kind: 'cloud', available: false, base_url: 'https://api.openai.com/v1', privacy_status: 'cloud', models: [],
    }] });
    desktop.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'desktop_status') return runtimeSnapshot;
      if (command === 'desktop_save_provider_connection') {
        const id = String(args?.connectionId);
        return { ...runtimeSnapshot, provider: 'openai', activeProviderConnectionId: id, providerConnections: [{ id, name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: String(args?.model), hasApiKey: true }] };
      }
      if (command === 'desktop_api_token') return 'test-token';
      throw new Error(`Unexpected desktop command: ${command}`);
    });
    render(<DesktopRuntimeControl providerSettingsRequest={1} />);
    await screen.findByRole('dialog', { name: /AI Provider/ });
    fireEvent.change(screen.getByLabelText('Provider type'), { target: { value: 'openai' } });
    fireEvent.change(screen.getByPlaceholderText('Paste your ChatGPT API key'), { target: { value: 'sk-rejected-private' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect and discover models' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not connect to this provider. Check the API key and endpoint');
    expect(screen.queryByText('sk-rejected-private')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Provider model' })).not.toBeInTheDocument();
  });

  it.each([
    {
      name: 'HTTP 402 billing failure',
      diagnostic: {
        failure_kind: 'http_status',
        category: 'billing',
        status_code: 402,
        transport_error_type: null,
        message: 'The provider reported insufficient balance or quota (HTTP 402).',
      },
      expectedAlert: 'The provider reported insufficient balance or quota (HTTP 402). Your workspace data is unchanged.',
    },
    {
      name: 'timeout failure with transport error type',
      diagnostic: {
        failure_kind: 'timeout',
        category: 'timeout',
        status_code: null,
        transport_error_type: 'ReadTimeout',
        message: 'The provider request timed out.',
      },
      expectedAlert: 'The provider request timed out (ReadTimeout). Your workspace data is unchanged.',
    },
    {
      name: 'connection failure with transport error type',
      diagnostic: {
        failure_kind: 'connection',
        category: 'connection',
        status_code: null,
        transport_error_type: 'ConnectError',
        message: 'The connection to the model provider failed.',
      },
      expectedAlert: 'The connection to the model provider failed (ConnectError). Your workspace data is unchanged.',
    },
  ])('surfaces allowlisted provider diagnostic for $name and trims pasted key whitespace', async ({ diagnostic, expectedAlert }) => {
    vi.spyOn(api, 'refreshModels').mockResolvedValue({
      providers: [{
        id: 'deepseek',
        label: 'DeepSeek',
        kind: 'cloud',
        available: false,
        base_url: 'https://api.deepseek.com',
        privacy_status: 'cloud',
        models: [],
        diagnostic,
      }],
    });
    desktop.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'desktop_status') return runtimeSnapshot;
      if (command === 'desktop_save_provider_connection') {
        const id = String(args?.connectionId);
        return {
          ...runtimeSnapshot,
          provider: 'deepseek',
          activeProviderConnectionId: id,
          providerConnections: [{ id, name: 'DeepSeek', providerType: 'deepseek', baseUrl: 'https://api.deepseek.com', model: String(args?.model), hasApiKey: true }],
        };
      }
      if (command === 'desktop_api_token') return 'test-token';
      throw new Error(`Unexpected desktop command: ${command}`);
    });

    render(<DesktopRuntimeControl providerSettingsRequest={1} />);
    await screen.findByRole('dialog', { name: /AI Provider/ });
    fireEvent.change(screen.getByLabelText('Provider type'), { target: { value: 'deepseek' } });
    fireEvent.change(screen.getByPlaceholderText('Paste your DeepSeek API key'), { target: { value: '  sk-deepseek-secret  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect and discover models' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(expectedAlert);
    expect(desktop.invoke).toHaveBeenCalledWith('desktop_save_provider_connection', expect.objectContaining({
      providerType: 'deepseek',
      providerApiKey: 'sk-deepseek-secret',
    }));
    expect(screen.queryByText(/sk-deepseek-secret/)).not.toBeInTheDocument();
  });
});
