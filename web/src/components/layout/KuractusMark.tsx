import { useId } from 'react';

interface KuractusMarkProps {
  className?: string;
  size?: number;
}

/**
 * Reusable Obsidian + Indigo Kuractus brand mark matching the splash orbital-cube
 * and zenith-orb geometry without inline scripts or fixed global SVG IDs.
 */
export function KuractusMark({ className, size }: KuractusMarkProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const id = (suffix: string) => `${uid}-${suffix}`;

  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="14 14 92 92"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={id('gR')} x1="-26" y1="-26" x2="26" y2="26" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.46" />
          <stop offset="45%" stopColor="#C7D2FE" stopOpacity="0.14" />
          <stop offset="100%" stopColor="#818CF8" stopOpacity="0.34" />
        </linearGradient>
        <linearGradient id={id('o1F')} x1="-44" y1="0" x2="44" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E4E4E7" stopOpacity="0.74" />
          <stop offset="50%" stopColor="#FFFFFF" stopOpacity="0.98" />
          <stop offset="100%" stopColor="#D4D4D8" stopOpacity="0.66" />
        </linearGradient>
        <linearGradient id={id('o1B')} x1="-44" y1="0" x2="44" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E4E4E7" stopOpacity="0.56" />
          <stop offset="50%" stopColor="#A1A1AA" stopOpacity="0.2" />
          <stop offset="100%" stopColor="#E4E4E7" stopOpacity="0.48" />
        </linearGradient>
        <linearGradient id={id('o2F')} x1="-44" y1="0" x2="44" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#C7D2FE" stopOpacity="0.48" />
          <stop offset="50%" stopColor="#F8FAFC" stopOpacity="0.86" />
          <stop offset="100%" stopColor="#C7D2FE" stopOpacity="0.64" />
        </linearGradient>
        <linearGradient id={id('o2B')} x1="-44" y1="0" x2="44" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#C7D2FE" stopOpacity="0.36" />
          <stop offset="50%" stopColor="#71717A" stopOpacity="0.16" />
          <stop offset="100%" stopColor="#C7D2FE" stopOpacity="0.4" />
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
          <stop offset="0%" stopColor="#818CF8" stopOpacity="0.62" />
          <stop offset="100%" stopColor="#818CF8" stopOpacity="0" />
        </radialGradient>
      </defs>
      <g transform="translate(60, 65.5)">
        <circle r="26.5" stroke={`url(#${id('gR')})`} strokeWidth="1.05" />
        <g transform="rotate(30)">
          <path d="M 44 0 A 44 14.2 0 0 0 -44 0" stroke={`url(#${id('o2B')})`} strokeWidth="1.75" strokeLinecap="round" />
        </g>
        <g transform="rotate(-30)">
          <path d="M -44 0 A 44 14.2 0 0 1 44 0" stroke={`url(#${id('o1B')})`} strokeWidth="1.95" strokeLinecap="round" />
        </g>
        <path d="M -13.16 -7.6 L 0 0 V 15.2 L -13.16 7.6 Z" fill={`url(#${id('cLG')})`} />
        <path d="M 13.16 -7.6 L 0 0 V 15.2 L 13.16 7.6 Z" fill={`url(#${id('cRG')})`} />
        <path d="M 0 -15.2 L 13.16 -7.6 L 0 0 L -13.16 -7.6 Z" fill={`url(#${id('cTG')})`} />
        <path d="M -13.16 -7.6 L 0 0 L 13.16 -7.6 M 0 0 V 15.2" stroke="#FFFFFF" strokeWidth="0.85" strokeLinecap="round" opacity="0.78" />
        <g transform="rotate(30)">
          <path d="M -44 0 A 44 14.2 0 0 0 44 0" stroke={`url(#${id('o2F')})`} strokeWidth="2.1" strokeLinecap="round" />
        </g>
        <g transform="rotate(-30)">
          <path d="M 44 0 A 44 14.2 0 0 1 -44 0" stroke={`url(#${id('o1F')})`} strokeWidth="2.5" strokeLinecap="round" />
        </g>
        <circle cx="-38.105" cy="22" r="3.45" fill={`url(#${id('pO')})`} />
        <circle cx="38.105" cy="22" r="3.45" fill={`url(#${id('pO')})`} />
        <g transform="translate(0, -37.5)">
          <circle r="15" fill={`url(#${id('aH')})`} opacity="0.82" />
          <circle r="6.8" stroke="#818CF8" strokeWidth="0.9" opacity="0.45" />
          <circle r="4.1" fill={`url(#${id('aJ')})`} />
        </g>
      </g>
    </svg>
  );
}
