import type { ReactNode } from 'react';

type MarkProps = {
  className?: string;
};

function Icon({ className, children }: MarkProps & { children: ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      focusable="false"
      viewBox="0 0 24 24"
    >
      {children}
    </svg>
  );
}

export function BrandMark({ className }: MarkProps) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      focusable="false"
      viewBox="0 0 32 32"
    >
      <rect fill="var(--surface-raised)" height="22" rx="6" width="22" x="3" y="7" />
      <rect fill="var(--violet)" height="22" rx="6" width="22" x="6" y="4" />
      <rect fill="var(--surface-0)" height="3" rx="1.5" width="12" x="11" y="10" />
      <rect fill="var(--surface-0)" height="3" rx="1.5" width="8" x="11" y="16" />
      <circle cx="24.5" cy="23.5" fill="var(--amber)" r="5.5" />
      <path d="M24.5 21v5M22 23.5h5" stroke="var(--surface-0)" strokeLinecap="round" strokeWidth="1.75" />
    </svg>
  );
}

export function HomeIcon({ className }: MarkProps) {
  return (
    <Icon className={className}>
      <path d="M4.5 11.5 12 5l7.5 6.5V19a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2z" stroke="currentColor" strokeLinejoin="round" strokeWidth="1.75" />
      <path d="M10 21v-6h4v6" stroke="currentColor" strokeLinejoin="round" strokeWidth="1.75" />
    </Icon>
  );
}

export function CalendarIcon({ className }: MarkProps) {
  return (
    <Icon className={className}>
      <rect height="16" rx="2.5" stroke="currentColor" strokeWidth="1.75" width="16" x="4" y="5.5" />
      <path d="M8 3.75v3.5M16 3.75v3.5M4 10h16" stroke="currentColor" strokeLinecap="round" strokeWidth="1.75" />
      <rect fill="currentColor" height="2.25" rx="0.5" width="2.25" x="8" y="13" />
      <rect fill="currentColor" height="2.25" rx="0.5" width="2.25" x="11.5" y="13" />
      <rect fill="currentColor" height="2.25" rx="0.5" width="2.25" x="15" y="13" />
    </Icon>
  );
}

export function AnalyticsIcon({ className }: MarkProps) {
  return (
    <Icon className={className}>
      <path d="M5 19V12M10.5 19V8M16 19v-5.5M21 19V5" stroke="currentColor" strokeLinecap="round" strokeWidth="1.75" />
    </Icon>
  );
}

export function PayoutsIcon({ className }: MarkProps) {
  return (
    <Icon className={className}>
      <path d="M7 8h9.5M16.5 8 14 5.5M16.5 8 14 10.5" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75" />
      <path d="M17 16H7.5M7.5 16 10 13.5M7.5 16 10 18.5" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75" />
    </Icon>
  );
}

export function MoreIcon({ className }: MarkProps) {
  return (
    <Icon className={className}>
      <circle cx="6" cy="12" fill="currentColor" r="1.6" />
      <circle cx="12" cy="12" fill="currentColor" r="1.6" />
      <circle cx="18" cy="12" fill="currentColor" r="1.6" />
    </Icon>
  );
}
