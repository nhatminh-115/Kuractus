import { useEffect, useId, useRef } from 'react';
import './kuractusSplash.css';

export const SPLASH_INTRO_DURATION_MS = 1850;
const TRAIL_SEGMENTS = 10;
const ORBIT_RX = 44;
const ORBIT_RY = 14.2;
// Half-ellipse Ramanujan approximation used as fallback when SVG path DOM methods are unavailable (e.g. jsdom).
const FALLBACK_FULL_ORBIT_LEN = Math.PI * (
  3 * (ORBIT_RX + ORBIT_RY) - Math.sqrt((3 * ORBIT_RX + ORBIT_RY) * (ORBIT_RX + 3 * ORBIT_RY))
);
const FALLBACK_HALF_ORBIT_LEN = FALLBACK_FULL_ORBIT_LEN / 2;

export interface KuractusSplashProps {
  fadingOut?: boolean;
  statusMessage?: string | null;
  errorMessage?: string | null;
  onRetry?: () => void;
  onContinueToWorkspace?: () => void;
  onAnimationComplete?: () => void;
  durationMs?: number;
}

interface RigRefs {
  group: SVGGElement | null;
  head: SVGGElement | null;
  segs: Array<SVGPathElement | null>;
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

function easeOutQuint(t: number): number {
  return 1 - Math.pow(1 - t, 5);
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function easeInOutSine(t: number): number {
  return -(Math.cos(Math.PI * t) - 1) / 2;
}

function segmentProgress(t: number, start: number, duration: number): number {
  return clamp01((t - start) / duration);
}

function safePathLength(el: SVGPathElement | null, fallback: number): number {
  if (el && typeof el.getTotalLength === 'function') {
    const length = el.getTotalLength();
    if (Number.isFinite(length) && length > 0) return length;
  }
  return fallback;
}

function safePointAtOrbit(
  s: number,
  deg: number,
  dir: 1 | -1,
  startAngle: number,
  masterPath: SVGPathElement | null,
  masterLen: number,
): { x: number; y: number } {
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  let lx: number;
  let ly: number;
  if (s < 0) {
    const u = clamp01((s + 0.3) / 0.3);
    const rs = easeOutCubic(u);
    const theta = startAngle - dir * Math.PI * 0.78 * (1 - u);
    lx = ORBIT_RX * rs * Math.cos(theta);
    ly = ORBIT_RY * rs * Math.sin(theta);
  } else if (masterPath && typeof masterPath.getPointAtLength === 'function') {
    const normalized = (((s % 1) + 1) % 1) * masterLen;
    const pt = masterPath.getPointAtLength(normalized);
    lx = pt.x;
    ly = pt.y;
  } else {
    const angle = startAngle + dir * 2 * Math.PI * (((s % 1) + 1) % 1);
    lx = ORBIT_RX * Math.cos(angle);
    ly = ORBIT_RY * Math.sin(angle);
  }
  return {
    x: lx * cos - ly * sin,
    y: lx * sin + ly * cos,
  };
}

function updateTrailRig(
  rig: RigRefs,
  s: number,
  span: number,
  opacity: number,
  scale: number,
  deg: number,
  dir: 1 | -1,
  startAngle: number,
  masterPath: SVGPathElement | null,
  masterLen: number,
): void {
  if (!rig.group) return;
  if (opacity <= 0.004) {
    rig.group.setAttribute('opacity', '0');
    return;
  }
  const headPt = safePointAtOrbit(s, deg, dir, startAngle, masterPath, masterLen);
  rig.head?.setAttribute('transform', `translate(${headPt.x.toFixed(2)},${headPt.y.toFixed(2)}) scale(${scale})`);
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i <= TRAIL_SEGMENTS; i += 1) {
    pts.push(safePointAtOrbit(Math.max(-0.3, s - span * (1 - i / TRAIL_SEGMENTS)), deg, dir, startAngle, masterPath, masterLen));
  }
  for (let j = 0; j < TRAIL_SEGMENTS; j += 1) {
    const seg = rig.segs[j];
    if (!seg) continue;
    const f = (j + 1) / TRAIL_SEGMENTS;
    const width = (0.35 + 2.15 * Math.pow(f, 1.45)) * scale;
    const color = f > 0.72 ? '#FFFFFF' : f > 0.38 ? '#C7D2FE' : '#818CF8';
    seg.setAttribute('d', `M ${pts[j].x.toFixed(2)} ${pts[j].y.toFixed(2)} L ${pts[j + 1].x.toFixed(2)} ${pts[j + 1].y.toFixed(2)}`);
    seg.setAttribute('stroke', color);
    seg.setAttribute('stroke-width', width.toFixed(2));
    seg.setAttribute('opacity', (Math.pow(f, 1.85) * 0.94).toFixed(3));
  }
  rig.group.setAttribute('opacity', opacity.toFixed(3));
}

function updateOrbitSweep(
  t: number,
  startTime: number,
  deg: number,
  dir: 1 | -1,
  startAngle: number,
  masterPath: SVGPathElement | null,
  masterLen: number,
  frontEl: SVGPathElement | null,
  frontLen: number,
  backEl: SVGPathElement | null,
  backLen: number,
  frontRig: RigRefs,
  backRig: RigRefs,
): void {
  const se = startTime + 0.36;
  const we = se + 0.98;
  const ce = we + 0.24;
  const sp = t <= se ? 0 : t < we ? easeInOutCubic((t - se) / 0.98) : 1;
  const fp = clamp01(sp / 0.5);
  const bp = clamp01((sp - 0.5) / 0.5);
  if (frontEl) {
    frontEl.setAttribute('opacity', fp > 0 ? '1' : '0');
    frontEl.setAttribute('stroke-dasharray', String(frontLen));
    frontEl.setAttribute('stroke-dashoffset', (frontLen * (1 - fp)).toFixed(2));
  }
  if (backEl) {
    backEl.setAttribute('opacity', bp > 0 ? '1' : '0');
    backEl.setAttribute('stroke-dasharray', String(backLen));
    backEl.setAttribute('stroke-dashoffset', (backLen * (1 - bp)).toFixed(2));
  }
  if (t < startTime || t > ce) {
    frontRig.group?.setAttribute('opacity', '0');
    backRig.group?.setAttribute('opacity', '0');
    return;
  }
  let s = -0.3;
  let o = 1;
  let v = 1;
  if (t < se) {
    const u = (t - startTime) / 0.36;
    s = -0.3 + 0.3 * u;
    o = clamp01(u * 2.6);
    v = 0.42 + 0.58 * u;
  } else if (t < we) {
    const u = (t - se) / 0.98;
    s = easeInOutCubic(u);
    const dv = u < 0.5 ? 12 * u * u : 12 * (1 - u) * (1 - u);
    v = 0.38 + 0.62 * clamp01(dv / 2.2);
  } else {
    const u = easeOutCubic((t - we) / 0.24);
    s = 1 + 0.08 * u;
    v = (1 - u) * 0.42;
    o = 1 - u;
  }
  if (s >= 0.5 && s < 1) {
    frontRig.group?.setAttribute('opacity', '0');
    updateTrailRig(backRig, s, 0.21 * v, o * 0.72, 0.86, deg, dir, startAngle, masterPath, masterLen);
  } else {
    backRig.group?.setAttribute('opacity', '0');
    updateTrailRig(frontRig, s, 0.21 * v, o, 1, deg, dir, startAngle, masterPath, masterLen);
  }
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function KuractusSplash({
  fadingOut = false,
  statusMessage,
  errorMessage,
  onRetry,
  onContinueToWorkspace,
  onAnimationComplete,
  durationMs = SPLASH_INTRO_DURATION_MS,
}: KuractusSplashProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const id = (suffix: string) => `${uid}-${suffix}`;
  const reducedMotion = prefersReducedMotion();

  const ringRef = useRef<SVGCircleElement>(null);
  const m1Ref = useRef<SVGPathElement>(null);
  const m2Ref = useRef<SVGPathElement>(null);
  const o1fRef = useRef<SVGPathElement>(null);
  const o1bRef = useRef<SVGPathElement>(null);
  const o2fRef = useRef<SVGPathElement>(null);
  const o2bRef = useRef<SVGPathElement>(null);
  const nLRef = useRef<SVGCircleElement>(null);
  const nRRef = useRef<SVGCircleElement>(null);
  const cTRef = useRef<SVGPathElement>(null);
  const cLRef = useRef<SVGPathElement>(null);
  const cRRef = useRef<SVGPathElement>(null);
  const cYRef = useRef<SVGPathElement>(null);
  const aARef = useRef<SVGCircleElement>(null);
  const aCRef = useRef<SVGCircleElement>(null);
  const aDRef = useRef<SVGCircleElement>(null);

  const p1FGroupRef = useRef<SVGGElement>(null);
  const p1BGroupRef = useRef<SVGGElement>(null);
  const p2FGroupRef = useRef<SVGGElement>(null);
  const p2BGroupRef = useRef<SVGGElement>(null);
  const p1FHeadRef = useRef<SVGGElement>(null);
  const p1BHeadRef = useRef<SVGGElement>(null);
  const p2FHeadRef = useRef<SVGGElement>(null);
  const p2BHeadRef = useRef<SVGGElement>(null);
  const p1FSegsRef = useRef<Array<SVGPathElement | null>>([]);
  const p1BSegsRef = useRef<Array<SVGPathElement | null>>([]);
  const p2FSegsRef = useRef<Array<SVGPathElement | null>>([]);
  const p2BSegsRef = useRef<Array<SVGPathElement | null>>([]);
  const completeCallbackRef = useRef(onAnimationComplete);
  completeCallbackRef.current = onAnimationComplete;

  useEffect(() => {
    const m1 = m1Ref.current;
    const m2 = m2Ref.current;
    const o1f = o1fRef.current;
    const o1b = o1bRef.current;
    const o2f = o2fRef.current;
    const o2b = o2bRef.current;

    const l1 = safePathLength(m1, FALLBACK_FULL_ORBIT_LEN);
    const l2 = safePathLength(m2, FALLBACK_FULL_ORBIT_LEN);
    const f1L = safePathLength(o1f, FALLBACK_HALF_ORBIT_LEN);
    const b1L = safePathLength(o1b, FALLBACK_HALF_ORBIT_LEN);
    const f2L = safePathLength(o2f, FALLBACK_HALF_ORBIT_LEN);
    const b2L = safePathLength(o2b, FALLBACK_HALF_ORBIT_LEN);

    const r1F: RigRefs = { group: p1FGroupRef.current, head: p1FHeadRef.current, segs: p1FSegsRef.current };
    const r1B: RigRefs = { group: p1BGroupRef.current, head: p1BHeadRef.current, segs: p1BSegsRef.current };
    const r2F: RigRefs = { group: p2FGroupRef.current, head: p2FHeadRef.current, segs: p2FSegsRef.current };
    const r2B: RigRefs = { group: p2BGroupRef.current, head: p2BHeadRef.current, segs: p2BSegsRef.current };

    const applyFrame = (t: number) => {
      updateOrbitSweep(t, 0.14, -30, 1, 0, m1, l1, o1f, f1L, o1b, b1L, r1F, r1B);
      updateOrbitSweep(t, 0.66, 30, -1, Math.PI, m2, l2, o2f, f2L, o2b, b2L, r2F, r2B);
      ringRef.current?.setAttribute('opacity', easeOutCubic(segmentProgress(t, 1.35, 0.9)).toFixed(3));
      nLRef.current?.setAttribute('opacity', easeOutQuint(segmentProgress(t, 0.98, 0.5)).toFixed(3));
      nRRef.current?.setAttribute('opacity', easeOutQuint(segmentProgress(t, 1.5, 0.5)).toFixed(3));
      cTRef.current?.setAttribute('opacity', easeOutQuint(segmentProgress(t, 1.92, 0.72)).toFixed(3));
      cLRef.current?.setAttribute('opacity', easeOutQuint(segmentProgress(t, 1.98, 0.72)).toFixed(3));
      cRRef.current?.setAttribute('opacity', easeOutQuint(segmentProgress(t, 2.04, 0.72)).toFixed(3));
      cYRef.current?.setAttribute('opacity', (0.75 * easeOutCubic(segmentProgress(t, 2.12, 0.65))).toFixed(3));
      const au = segmentProgress(t, 2.6, 1.4);
      const es = easeInOutSine(au);
      aDRef.current?.setAttribute('opacity', es.toFixed(3));
      aARef.current?.setAttribute('opacity', (0.8 * es).toFixed(3));
      aCRef.current?.setAttribute('opacity', (0.34 * easeOutCubic(segmentProgress(t, 2.85, 1.05))).toFixed(3));
    };

    if (reducedMotion || durationMs <= 0) {
      applyFrame(4);
      completeCallbackRef.current?.();
      return undefined;
    }

    let frameId = 0;
    let startTs: number | null = null;
    let completed = false;

    const tick = (ts: number) => {
      if (startTs === null) startTs = ts;
      const elapsedMs = ts - startTs;
      const normalizedTime = Math.min(4, (elapsedMs / durationMs) * 4);
      applyFrame(normalizedTime);
      if (normalizedTime < 4) {
        frameId = window.requestAnimationFrame(tick);
      } else if (!completed) {
        completed = true;
        completeCallbackRef.current?.();
      }
    };

    // Paint frame 0 synchronously and animate smoothly via RAF.
    applyFrame(0);
    frameId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [durationMs, reducedMotion]);

  const renderParticleRig = (
    groupRef: React.RefObject<SVGGElement>,
    headRef: React.RefObject<SVGGElement>,
    segsRef: React.MutableRefObject<Array<SVGPathElement | null>>,
  ) => (
    <g ref={groupRef} opacity="0">
      {Array.from({ length: TRAIL_SEGMENTS }, (_, idx) => (
        <path
          key={idx}
          ref={(el) => { segsRef.current[idx] = el; }}
          strokeLinecap="round"
          fill="none"
        />
      ))}
      <g ref={headRef}>
        <circle r="7.2" fill={`url(#${id('pH')})`} />
        <circle r="1.85" fill="#FFFFFF" />
      </g>
    </g>
  );

  return (
    <div
      className={`kuractus-splash ${fadingOut ? 'is-fading-out' : ''} ${reducedMotion ? 'is-reduced-motion' : ''}`}
      data-testid="kuractus-splash"
      role="status"
      aria-live="polite"
      aria-label="Starting Kuractus"
    >
      <div className="kuractus-splash__wrap">
        <div className="kuractus-splash__ambient" />
        <div className="kuractus-splash__mark">
          <svg viewBox="0 0 120 120" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
            <defs>
              <radialGradient id={id('pH')} cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#FFFFFF" stopOpacity="1" />
                <stop offset="30%" stopColor="#C7D2FE" stopOpacity="0.5" />
                <stop offset="100%" stopColor="#818CF8" stopOpacity="0" />
              </radialGradient>
              <linearGradient id={id('gR')} x1="-26" y1="-26" x2="26" y2="26" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.42" />
                <stop offset="45%" stopColor="#C7D2FE" stopOpacity="0.1" />
                <stop offset="100%" stopColor="#818CF8" stopOpacity="0.28" />
              </linearGradient>
              <linearGradient id={id('o1F')} x1="-44" y1="0" x2="44" y2="0" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#E4E4E7" stopOpacity="0.72" />
                <stop offset="50%" stopColor="#FFFFFF" stopOpacity="0.98" />
                <stop offset="100%" stopColor="#D4D4D8" stopOpacity="0.62" />
              </linearGradient>
              <linearGradient id={id('o1B')} x1="-44" y1="0" x2="44" y2="0" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#E4E4E7" stopOpacity="0.55" />
                <stop offset="50%" stopColor="#A1A1AA" stopOpacity="0.18" />
                <stop offset="100%" stopColor="#E4E4E7" stopOpacity="0.48" />
              </linearGradient>
              <linearGradient id={id('o2F')} x1="-44" y1="0" x2="44" y2="0" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#C7D2FE" stopOpacity="0.45" />
                <stop offset="50%" stopColor="#F8FAFC" stopOpacity="0.82" />
                <stop offset="100%" stopColor="#C7D2FE" stopOpacity="0.62" />
              </linearGradient>
              <linearGradient id={id('o2B')} x1="-44" y1="0" x2="44" y2="0" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#C7D2FE" stopOpacity="0.34" />
                <stop offset="50%" stopColor="#71717A" stopOpacity="0.13" />
                <stop offset="100%" stopColor="#C7D2FE" stopOpacity="0.38" />
              </linearGradient>
              <linearGradient id={id('cTG')} x1="-10" y1="-15" x2="10" y2="0" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#FFFFFF" />
                <stop offset="100%" stopColor="#CBD5E1" />
              </linearGradient>
              <linearGradient id={id('cLG')} x1="-13" y1="-7" x2="0" y2="15" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#B4BCD0" />
                <stop offset="100%" stopColor="#646C84" />
              </linearGradient>
              <linearGradient id={id('cRG')} x1="13" y1="-7" x2="0" y2="15" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#565E76" />
                <stop offset="100%" stopColor="#272C3C" />
              </linearGradient>
              <radialGradient id={id('pO')} cx="35%" cy="32%" r="65%">
                <stop offset="0%" stopColor="#FFFFFF" />
                <stop offset="100%" stopColor="#94A3B8" />
              </radialGradient>
              <radialGradient id={id('aJ')} cx="34%" cy="30%" r="68%">
                <stop offset="0%" stopColor="#FFFFFF" />
                <stop offset="35%" stopColor="#C7D2FE" />
                <stop offset="75%" stopColor="#818CF8" />
                <stop offset="100%" stopColor="#4F46E5" />
              </radialGradient>
              <radialGradient id={id('aH')} cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#818CF8" stopOpacity="0.58" />
                <stop offset="100%" stopColor="#818CF8" stopOpacity="0" />
              </radialGradient>
            </defs>
            <g transform="translate(60, 65.5)">
              <circle ref={ringRef} r="26.5" stroke={`url(#${id('gR')})`} strokeWidth="0.85" opacity="0" />
              <g transform="rotate(30)">
                <path ref={o2bRef} d="M 44 0 A 44 14.2 0 0 0 -44 0" stroke={`url(#${id('o2B')})`} strokeWidth="1.45" strokeLinecap="round" opacity="0" />
              </g>
              <g transform="rotate(-30)">
                <path ref={o1bRef} d="M -44 0 A 44 14.2 0 0 1 44 0" stroke={`url(#${id('o1B')})`} strokeWidth="1.65" strokeLinecap="round" opacity="0" />
              </g>
              <g opacity="0">
                <path ref={m1Ref} d="M 44 0 A 44 14.2 0 1 1 -44 0 A 44 14.2 0 1 1 44 0" />
                <path ref={m2Ref} d="M -44 0 A 44 14.2 0 1 0 44 0 A 44 14.2 0 1 0 -44 0" />
              </g>
              {renderParticleRig(p1BGroupRef, p1BHeadRef, p1BSegsRef)}
              {renderParticleRig(p2BGroupRef, p2BHeadRef, p2BSegsRef)}
              <path ref={cLRef} d="M -13.16 -7.6 L 0 0 V 15.2 L -13.16 7.6 Z" fill={`url(#${id('cLG')})`} opacity="0" />
              <path ref={cRRef} d="M 13.16 -7.6 L 0 0 V 15.2 L 13.16 7.6 Z" fill={`url(#${id('cRG')})`} opacity="0" />
              <path ref={cTRef} d="M 0 -15.2 L 13.16 -7.6 L 0 0 L -13.16 -7.6 Z" fill={`url(#${id('cTG')})`} opacity="0" />
              <path ref={cYRef} d="M -13.16 -7.6 L 0 0 L 13.16 -7.6 M 0 0 V 15.2" stroke="#FFFFFF" strokeWidth="0.7" strokeLinecap="round" opacity="0" />
              <g transform="rotate(30)">
                <path ref={o2fRef} d="M -44 0 A 44 14.2 0 0 0 44 0" stroke={`url(#${id('o2F')})`} strokeWidth="1.85" strokeLinecap="round" opacity="0" />
              </g>
              <g transform="rotate(-30)">
                <path ref={o1fRef} d="M 44 0 A 44 14.2 0 0 1 -44 0" stroke={`url(#${id('o1F')})`} strokeWidth="2.3" strokeLinecap="round" opacity="0" />
              </g>
              {renderParticleRig(p1FGroupRef, p1FHeadRef, p1FSegsRef)}
              {renderParticleRig(p2FGroupRef, p2FHeadRef, p2FSegsRef)}
              <g transform="translate(-38.105, 22)">
                <circle ref={nLRef} r="3.15" fill={`url(#${id('pO')})`} opacity="0" />
              </g>
              <g transform="translate(38.105, 22)">
                <circle ref={nRRef} r="3.15" fill={`url(#${id('pO')})`} opacity="0" />
              </g>
              <g transform="translate(0, -37.5)">
                <circle ref={aARef} r="15" fill={`url(#${id('aH')})`} opacity="0" />
                <circle ref={aCRef} r="6.4" stroke="#818CF8" strokeWidth="0.6" opacity="0" />
                <circle ref={aDRef} r="3.65" fill={`url(#${id('aJ')})`} opacity="0" />
              </g>
            </g>
          </svg>
        </div>
        <div className="kuractus-splash__wordmark">
          <h1>Kuractus</h1>
          <p>YOUR PERSONAL WORKSPACE</p>
        </div>
        {errorMessage ? (
          <>
            <div className="kuractus-splash__status" role="alert">
              <span>{errorMessage}</span>
            </div>
            <div className="kuractus-splash__actions">
              {onRetry ? <button type="button" className="primary-soft-button" onClick={onRetry}>Retry</button> : null}
              {onContinueToWorkspace ? <button type="button" className="secondary-button" onClick={onContinueToWorkspace}>Open Workspace</button> : null}
            </div>
          </>
        ) : statusMessage ? (
          <div className="kuractus-splash__status">
            <span className="kuractus-splash__pulse" aria-hidden="true" />
            <span>{statusMessage}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
