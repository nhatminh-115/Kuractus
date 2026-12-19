import { invoke, isTauri } from '@tauri-apps/api/core';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { RuntimePhase } from '../global/DesktopRuntimeControl';
import { setApiToken } from '../../services/api';
import { KuractusSplash, SPLASH_INTRO_DURATION_MS, prefersReducedMotion } from './KuractusSplash';

interface DesktopBootStatus {
  phase: RuntimePhase;
  message?: string;
  legacyDataDetected?: boolean;
}

export interface DesktopBootReadyState {
  initialRuntimePhase: RuntimePhase;
  openDesktopSettingsOnMount: boolean;
}

interface DesktopBootGateProps {
  children: (bootState?: DesktopBootReadyState) => ReactNode;
  introDurationMs?: number;
  pollIntervalMs?: number;
  fadeOutMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 180;
const FADE_OUT_DURATION_MS = 300;
const MAX_IPC_FAILURES = 15;

export function DesktopBootGate({
  children,
  introDurationMs = SPLASH_INTRO_DURATION_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  fadeOutMs = FADE_OUT_DURATION_MS,
}: DesktopBootGateProps) {
  const desktop = isTauri();
  const [introComplete, setIntroComplete] = useState(!desktop);
  const [bootDecision, setBootDecision] = useState<DesktopBootReadyState | null>(null);
  const [liveMessage, setLiveMessage] = useState<string | null>(null);
  const [ipcError, setIpcError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const [splashStage, setSplashStage] = useState<'visible' | 'fading' | 'done'>(desktop ? 'visible' : 'done');

  const handleAnimationComplete = useCallback(() => {
    setIntroComplete(true);
  }, []);

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    let timer: number | undefined;
    let failures = 0;
    let stoppedCount = 0;
    let sawActiveBootPhase = false;

    const probeRuntime = async () => {
      if (!active) return;
      try {
        const status = await invoke<DesktopBootStatus>('desktop_status');
        if (!active) return;
        failures = 0;
        setIpcError(null);

        if (status.phase === 'starting' || status.phase === 'reconnecting') {
          sawActiveBootPhase = true;
          stoppedCount = 0;
        }

        const terminalStopped = status.phase === 'stopped' && (sawActiveBootPhase || stoppedCount >= 12);
        if (status.phase === 'stopped') {
          stoppedCount += 1;
        }

        if (status.legacyDataDetected || status.phase === 'error' || status.phase === 'degraded' || terminalStopped) {
          await invoke<string>('desktop_api_token').then((token) => setApiToken(token)).catch(() => false);
          if (!active) return;
          setBootDecision({
            initialRuntimePhase: status.phase,
            openDesktopSettingsOnMount: true,
          });
          return;
        }

        if (status.phase === 'ready') {
          try {
            const token = await invoke<string>('desktop_api_token');
            setApiToken(token);
          } catch {
            // Retry on the next tick until the local token IPC is ready too.
            if (active) {
              setLiveMessage('Connecting local workspace…');
              timer = window.setTimeout(() => void probeRuntime(), pollIntervalMs);
            }
            return;
          }
          if (!active) return;
          setBootDecision({
            initialRuntimePhase: 'ready',
            openDesktopSettingsOnMount: false,
          });
          return;
        }

        setLiveMessage(status.message || 'Starting local workspace…');
        timer = window.setTimeout(() => void probeRuntime(), pollIntervalMs);
      } catch (error) {
        failures += 1;
        if (!active) return;
        if (failures >= MAX_IPC_FAILURES) {
          setIpcError(error instanceof Error ? error.message : 'Unable to reach the Kuractus desktop runtime.');
          return;
        }
        setLiveMessage('Starting local workspace…');
        timer = window.setTimeout(() => void probeRuntime(), pollIntervalMs);
      }
    };

    void probeRuntime();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [desktop, pollIntervalMs, retrySeq]);

  useEffect(() => {
    if (!desktop || !introComplete || !bootDecision || splashStage !== 'visible') return;
    setSplashStage('fading');
  }, [bootDecision, desktop, introComplete, splashStage]);

  useEffect(() => {
    if (!desktop || splashStage !== 'fading') return;
    const delay = prefersReducedMotion() ? Math.min(fadeOutMs, 120) : fadeOutMs;
    const timer = window.setTimeout(() => setSplashStage('done'), delay);
    return () => window.clearTimeout(timer);
  }, [desktop, fadeOutMs, splashStage]);

  if (!desktop) {
    return <>{children(undefined)}</>;
  }

  const mountApp = splashStage !== 'visible';
  const showSplash = splashStage !== 'done';
  const waitingPastIntro = introComplete && !bootDecision && !ipcError;

  return (
    <>
      {mountApp && bootDecision ? children(bootDecision) : null}
      {showSplash ? (
        <KuractusSplash
          fadingOut={splashStage === 'fading'}
          statusMessage={waitingPastIntro ? (liveMessage ?? 'Starting local workspace…') : null}
          errorMessage={introComplete ? ipcError : null}
          onRetry={() => {
            setIpcError(null);
            setLiveMessage('Starting local workspace…');
            setRetrySeq((n) => n + 1);
          }}
          onContinueToWorkspace={() => {
            setIpcError(null);
            setBootDecision({ initialRuntimePhase: 'error', openDesktopSettingsOnMount: true });
          }}
          onAnimationComplete={handleAnimationComplete}
          durationMs={introDurationMs}
        />
      ) : null}
    </>
  );
}
