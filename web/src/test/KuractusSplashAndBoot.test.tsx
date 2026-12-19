import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { getApiToken, setApiToken } from '../services/api';

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(() => true),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => tauriMocks.invoke(...args),
  isTauri: () => tauriMocks.isTauri(),
}));

import { DesktopBootGate, type DesktopBootReadyState } from '../components/layout/DesktopBootGate';
import { KuractusSplash, SPLASH_INTRO_DURATION_MS } from '../components/layout/KuractusSplash';
import { KuractusMark } from '../components/layout/KuractusMark';
import { Sidebar } from '../components/layout/Sidebar';
import { Topbar } from '../components/layout/Topbar';

describe('KuractusSplash, KuractusMark, and DesktopBootGate', () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    setApiToken(null);
    tauriMocks.isTauri.mockReturnValue(true);
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  it('uses fast (~1.85s) default pacing and renders CSP-safe SVG without inline scripts', () => {
    expect(SPLASH_INTRO_DURATION_MS).toBeGreaterThanOrEqual(1800);
    expect(SPLASH_INTRO_DURATION_MS).toBeLessThanOrEqual(2200);

    const { container } = render(<KuractusSplash statusMessage="Starting local workspace…" />);
    expect(screen.getByText('Kuractus')).toBeInTheDocument();
    expect(screen.getByText('YOUR PERSONAL WORKSPACE')).toBeInTheDocument();
    expect(screen.getByText('Starting local workspace…')).toBeInTheDocument();
    expect(container.querySelector('svg script')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
  });

  it('waits for desktop_status ready + desktop_api_token, fades cleanly, mounts App once without startup reload key', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    const mountedStates: Array<DesktopBootReadyState | undefined> = [];
    let actualMountCount = 0;

    function BootedApp({ boot }: { boot?: DesktopBootReadyState }) {
      useEffect(() => {
        actualMountCount += 1;
        mountedStates.push(boot);
      }, []);
      return <main data-testid="booted-app">Workspace phase: {boot?.initialRuntimePhase}</main>;
    }

    tauriMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'desktop_status') return { phase: 'ready', message: 'Runtime ready', legacyDataDetected: false };
      if (command === 'desktop_api_token') return 'boot-token-123';
      throw new Error(`Unexpected IPC: ${command}`);
    });

    render(
      <DesktopBootGate introDurationMs={45} pollIntervalMs={10} fadeOutMs={25}>
        {(boot) => <BootedApp boot={boot} />}
      </DesktopBootGate>,
    );

    // Immediately displays splash while booting and does not mount App prematurely.
    expect(screen.getByTestId('kuractus-splash')).toBeInTheDocument();
    expect(screen.queryByTestId('booted-app')).toBeNull();

    // After intro + fade, App is mounted once with token set and splash unmounts.
    await waitFor(() => expect(screen.getByTestId('booted-app')).toBeInTheDocument());
    expect(screen.getByTestId('booted-app')).toHaveTextContent('Workspace phase: ready');
    expect(getApiToken()).toBe('boot-token-123');
    await waitFor(() => expect(screen.queryByTestId('kuractus-splash')).toBeNull());

    expect(actualMountCount).toBe(1);
    expect(mountedStates).toEqual([
      { initialRuntimePhase: 'ready', openDesktopSettingsOnMount: false },
    ]);
    expect(setItemSpy).not.toHaveBeenCalledWith('aura:desktop-awaiting-api-ready', '1');
    setItemSpy.mockRestore();
  });

  it('holds on settled glowing mark with status line when sidecar takes longer than intro, including initial stopped -> starting -> ready', async () => {
    let phase: 'stopped' | 'starting' | 'ready' = 'stopped';
    let polls = 0;
    tauriMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'desktop_status') {
        polls += 1;
        if (polls >= 2 && phase === 'stopped') phase = 'starting';
        return {
          phase,
          message: phase === 'ready' ? 'Runtime ready' : 'Starting Python workspace sidecar…',
          legacyDataDetected: false,
        };
      }
      if (command === 'desktop_api_token') return 'ready-token-456';
      throw new Error(`Unexpected IPC: ${command}`);
    });

    render(
      <DesktopBootGate introDurationMs={30} pollIntervalMs={15} fadeOutMs={20}>
        {(boot) => <div data-testid="booted-app">Ready:{boot?.initialRuntimePhase}</div>}
      </DesktopBootGate>,
    );

    await waitFor(() => expect(screen.getByText('Starting Python workspace sidecar…')).toBeInTheDocument());
    expect(screen.queryByTestId('booted-app')).toBeNull();

    await act(async () => {
      phase = 'ready';
    });

    await waitFor(() => expect(screen.getByTestId('booted-app')).toHaveTextContent('Ready:ready'));
    await waitFor(() => expect(screen.queryByTestId('kuractus-splash')).toBeNull());
    expect(getApiToken()).toBe('ready-token-456');
  });

  it('hands off cleanly with Desktop Settings open when startup reports error or legacyDataDetected', async () => {
    tauriMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'desktop_status') {
        return { phase: 'degraded', message: 'Legacy Postgres detected', legacyDataDetected: true };
      }
      if (command === 'desktop_api_token') throw new Error('Token unavailable yet');
      throw new Error(`Unexpected IPC: ${command}`);
    });

    let capturedBoot: DesktopBootReadyState | undefined;
    render(
      <DesktopBootGate introDurationMs={25} pollIntervalMs={10} fadeOutMs={20}>
        {(boot) => {
          capturedBoot = boot;
          return <div data-testid="legacy-app">{String(boot?.openDesktopSettingsOnMount)}</div>;
        }}
      </DesktopBootGate>,
    );

    await waitFor(() => expect(screen.getByTestId('legacy-app')).toHaveTextContent('true'));
    expect(capturedBoot).toEqual({ initialRuntimePhase: 'degraded', openDesktopSettingsOnMount: true });
    await waitFor(() => expect(screen.queryByTestId('kuractus-splash')).toBeNull());
  });

  it('shows Retry and Open Workspace actions if desktop_status IPC fails repeatedly', async () => {
    tauriMocks.invoke.mockRejectedValue(new Error('Desktop bridge offline'));

    render(
      <DesktopBootGate introDurationMs={15} pollIntervalMs={1} fadeOutMs={15}>
        {(boot) => <div data-testid="recovered-app">{boot?.initialRuntimePhase}</div>}
      </DesktopBootGate>,
    );

    expect(await screen.findByText('Desktop bridge offline')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open Workspace' }));

    await waitFor(() => expect(screen.getByTestId('recovered-app')).toHaveTextContent('error'));
    await waitFor(() => expect(screen.queryByTestId('kuractus-splash')).toBeNull());
  });

  it('respects prefers-reduced-motion without animation errors', async () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    const onComplete = vi.fn();
    render(<KuractusSplash onAnimationComplete={onComplete} />);
    expect(screen.getByTestId('kuractus-splash')).toHaveClass('is-reduced-motion');
    expect(onComplete).toHaveBeenCalledOnce();
  });

  it('skips DesktopBootGate blocking in non-Tauri web mode', () => {
    tauriMocks.isTauri.mockReturnValue(false);
    render(
      <DesktopBootGate>
        {() => <div data-testid="web-app">Web mode ready</div>}
      </DesktopBootGate>,
    );
    expect(screen.getByTestId('web-app')).toBeInTheDocument();
    expect(screen.queryByTestId('kuractus-splash')).toBeNull();
    expect(tauriMocks.invoke).not.toHaveBeenCalled();
  });

  it('renders KuractusMark with unique gradient IDs across Sidebar and Topbar', () => {
    const { container } = render(
      <>
        <Sidebar
          projects={[]}
          collapsed={false}
          runtimePhase="ready"
          active="home"
          activeProjectId={null}
          onCollapsedChange={vi.fn()}
          onNavigate={vi.fn()}
          onProjectOpen={vi.fn()}
          onNewProject={vi.fn()}
        />
        <Topbar
          projectName="Alpha"
          globalTitle="Board"
          projectWorkspace
          desktop
          createLabel="New project"
          inspectorOpen={false}
          onToggleInspector={vi.fn()}
          onOpenSearch={vi.fn()}
          onCreate={vi.fn()}
          onLockApp={vi.fn()}
        />
        <KuractusMark size={20} />
      </>,
    );

    const gradientIds = Array.from(container.querySelectorAll('linearGradient, radialGradient')).map((el) => el.id);
    expect(gradientIds.length).toBeGreaterThanOrEqual(30);
    expect(new Set(gradientIds).size).toBe(gradientIds.length);
    expect(container.querySelector('.sidebar-brand__mark svg')).not.toBeNull();
    expect(container.querySelector('.topbar__brand svg')).not.toBeNull();
  });
});
