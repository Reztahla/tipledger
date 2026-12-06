import type { ReactNode } from 'react';

type NavIconName = 'home' | 'calendar' | 'analytics' | 'payouts' | 'more';

type NavIconProps = {
  filled?: boolean;
  name: NavIconName;
};

function assertNever(value: never): never {
  throw new Error(`Unhandled navigation icon: ${String(value)}`);
}

function IconFrame({ children }: { children: ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      className="nav-icon"
      fill="none"
      focusable="false"
      height="22"
      viewBox="0 0 24 24"
      width="22"
    >
      {children}
    </svg>
  );
}

function HomeIcon({ filled }: { filled: boolean }) {
  return (
    <IconFrame>
      <path
        d="M4.4 10.7 12 4.3l7.6 6.4v8.6A1.7 1.7 0 0 1 17.9 21h-3.3v-5.3H9.4V21H6.1A1.7 1.7 0 0 1 4.4 19.3z"
        fill={filled ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="1.7"
      />
    </IconFrame>
  );
}

function CalendarIcon({ filled }: { filled: boolean }) {
  return (
    <IconFrame>
      <rect
        fill={filled ? 'currentColor' : 'none'}
        height="14.5"
        rx="2.2"
        stroke="currentColor"
        strokeWidth="1.7"
        width="16"
        x="4"
        y="6"
      />
      <path
        d="M8 3.7v3.6M16 3.7v3.6"
        stroke={filled ? 'var(--surface-1)' : 'currentColor'}
        strokeLinecap="round"
        strokeWidth="1.7"
      />
      <path d="M4 10.4h16" stroke={filled ? 'var(--surface-1)' : 'currentColor'} strokeWidth="1.7" />
      {filled ? null : (
        <g fill="currentColor">
          <circle cx="8.2" cy="14" r="0.95" />
          <circle cx="12" cy="14" r="0.95" />
          <circle cx="15.8" cy="14" r="0.95" />
          <circle cx="8.2" cy="17.4" r="0.95" />
          <circle cx="12" cy="17.4" r="0.95" />
        </g>
      )}
    </IconFrame>
  );
}

function AnalyticsIcon({ filled }: { filled: boolean }) {
  const opacity = filled ? 1 : undefined;
  return (
    <IconFrame>
      <rect fill="currentColor" height="7" opacity={opacity} rx="1.2" width="3.2" x="4.4" y="13" />
      <rect fill="currentColor" height="12.2" opacity={opacity} rx="1.2" width="3.2" x="10.4" y="7.8" />
      <rect fill="currentColor" height="9.4" opacity={opacity} rx="1.2" width="3.2" x="16.4" y="10.6" />
    </IconFrame>
  );
}

function PayoutsIcon({ filled }: { filled: boolean }) {
  return (
    <IconFrame>
      <path
        d="M8.2 8.2h10.2L15.2 5M15.8 15.8H5.6L8.8 19"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={filled ? 2.15 : 1.7}
      />
    </IconFrame>
  );
}

function MoreIcon({ filled }: { filled: boolean }) {
  const radius = filled ? 1.7 : 1.35;
  return (
    <IconFrame>
      <circle cx="6" cy="12" fill="currentColor" r={radius} />
      <circle cx="12" cy="12" fill="currentColor" r={radius} />
      <circle cx="18" cy="12" fill="currentColor" r={radius} />
    </IconFrame>
  );
}

export function NavIcon({ filled = false, name }: NavIconProps) {
  switch (name) {
    case 'home':
      return <HomeIcon filled={filled} />;
    case 'calendar':
      return <CalendarIcon filled={filled} />;
    case 'analytics':
      return <AnalyticsIcon filled={filled} />;
    case 'payouts':
      return <PayoutsIcon filled={filled} />;
    case 'more':
      return <MoreIcon filled={filled} />;
    default:
      return assertNever(name);
  }
}

export function BrandMark({ size = 28 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      className="brand-mark"
      focusable="false"
      height={size}
      viewBox="0 0 32 32"
      width={size}
    >
      <rect className="brand-mark__tile" height="32" rx="8" width="32" />
      <path className="brand-mark__glyph" d="M8 8.2h16v3.1h-6.35V24h-3.3V11.3H8z" />
      <rect className="brand-mark__line" height="2.4" rx="0.7" width="4.2" x="20.1" y="14.4" />
      <rect className="brand-mark__line" height="2.4" rx="0.7" width="4.2" x="20.1" y="18.4" />
      <rect className="brand-mark__rule" height="2" rx="1" width="16" x="8" y="24.4" />
    </svg>
  );
}

export function BrandLockup({ label = 'TipLedger', size = 26 }: { label?: string; size?: number }) {
  return (
    <div className="brand-lockup">
      <BrandMark size={size} />
      <p>{label}</p>
    </div>
  );
}

type GlyphName =
  | 'plus'
  | 'chevron-left'
  | 'chevron-right'
  | 'chevron-down'
  | 'calendar'
  | 'arrow-in'
  | 'arrow-out'
  | 'adjust'
  | 'flag'
  | 'check'
  | 'copy'
  | 'download'
  | 'printer'
  | 'sliders';

/** Small decorative line glyphs. Every use sits beside visible text. */
export function Glyph({ name, size = 18 }: { name: GlyphName; size?: number }) {
  const stroke = {
    fill: 'none',
    stroke: 'currentColor',
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    strokeWidth: 1.8,
  };
  return (
    <svg aria-hidden="true" className="glyph" focusable="false" height={size} viewBox="0 0 24 24" width={size}>
      {name === 'plus' ? <path d="M12 5v14M5 12h14" {...stroke} strokeWidth={2.2} /> : null}
      {name === 'chevron-left' ? <path d="m14.5 5.5-6.5 6.5 6.5 6.5" {...stroke} strokeWidth={2.2} /> : null}
      {name === 'chevron-right' ? <path d="m9.5 5.5 6.5 6.5-6.5 6.5" {...stroke} strokeWidth={2.2} /> : null}
      {name === 'chevron-down' ? <path d="m6 9.5 6 6 6-6" {...stroke} strokeWidth={2} /> : null}
      {name === 'calendar' ? (
        <>
          <rect height="15" rx="3" width="16" x="4" y="5.5" {...stroke} />
          <path d="M8 3.5v4M16 3.5v4M4 10.5h16" {...stroke} />
        </>
      ) : null}
      {name === 'arrow-in' ? <path d="M12 5v13M6.5 12.5 12 18l5.5-5.5" {...stroke} strokeWidth={2} /> : null}
      {name === 'arrow-out' ? <path d="M12 19V6M6.5 11.5 12 6l5.5 5.5" {...stroke} strokeWidth={2} /> : null}
      {name === 'adjust' ? <path d="M5 8.5h9M5 15.5h14M17 5.5v6M9.5 12.5v6" {...stroke} strokeWidth={2} /> : null}
      {name === 'flag' ? <path d="M6 20.5V4.5M6 5h10.5l-2 4 2 4H6" {...stroke} strokeWidth={2} /> : null}
      {name === 'check' ? <path d="m5.5 12.5 4.2 4.2 8.8-9.4" {...stroke} strokeWidth={2.2} /> : null}
      {name === 'copy' ? (
        <>
          <rect height="11" rx="2.5" width="11" x="9" y="9" {...stroke} />
          <path d="M15 9V6.5A2.5 2.5 0 0 0 12.5 4h-6A2.5 2.5 0 0 0 4 6.5v6A2.5 2.5 0 0 0 6.5 15H9" {...stroke} />
        </>
      ) : null}
      {name === 'download' ? <path d="M12 4.5v10.5M7.5 10.5 12 15l4.5-4.5M5 19.5h14" {...stroke} strokeWidth={2} /> : null}
      {name === 'printer' ? (
        <>
          <path d="M7 8.5V4.5h10v4" {...stroke} />
          <rect height="7" rx="2" width="16" x="4" y="8.5" {...stroke} />
          <path d="M7 13.5h10v6H7z" {...stroke} />
        </>
      ) : null}
      {name === 'sliders' ? (
        <>
          <path d="M4 7h9M17 7h3M4 17h3M11 17h9" {...stroke} />
          <circle cx="15" cy="7" r="2" {...stroke} />
          <circle cx="9" cy="17" r="2" {...stroke} />
        </>
      ) : null}
    </svg>
  );
}

export type { GlyphName, NavIconName };
