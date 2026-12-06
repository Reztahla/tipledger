import type { ReactNode } from 'react';

type RouteIllustrationKind = 'empty' | 'error' | 'loading';

type TransientStateProps = {
  children: ReactNode;
  kind: RouteIllustrationKind;
};

function assertNever(value: never): never {
  throw new Error(`Unhandled route illustration: ${String(value)}`);
}

// Theme-aware: every fill comes from CSS classes bound to the design tokens.
export function RouteIllustration({ kind }: { kind: RouteIllustrationKind }) {
  switch (kind) {
    case 'empty':
      return (
        <svg aria-hidden="true" className="route-illustration route-illustration--empty" focusable="false" viewBox="0 0 96 64">
          <rect className="route-illustration__frame" height="56" rx="12" width="88" x="4" y="4" />
          <rect className="route-illustration__line" height="8" rx="4" width="40" x="14" y="16" />
          <rect className="route-illustration__line" height="8" rx="4" width="56" x="14" y="30" />
          <rect className="route-illustration__accent" height="10" rx="5" width="28" x="14" y="44" />
        </svg>
      );
    case 'error':
      return (
        <svg aria-hidden="true" className="route-illustration route-illustration--error" focusable="false" viewBox="0 0 96 64">
          <rect className="route-illustration__frame route-illustration__frame--alert" height="56" rx="12" width="88" x="4" y="4" />
          <path className="route-illustration__alert-mark" d="M48 16v20" strokeLinecap="round" strokeWidth="4" />
          <circle className="route-illustration__alert-dot" cx="48" cy="46" r="3" />
        </svg>
      );
    case 'loading':
      return (
        <svg aria-hidden="true" className="route-illustration route-illustration--loading" focusable="false" viewBox="0 0 96 64">
          <rect className="route-illustration__frame" height="56" rx="12" width="88" x="4" y="4" />
          <rect className="route-illustration__shimmer" height="8" rx="4" width="52" x="14" y="18" />
          <rect className="route-illustration__shimmer" height="8" rx="4" width="64" x="14" y="32" />
          <rect className="route-illustration__shimmer" height="8" rx="4" width="36" x="14" y="46" />
        </svg>
      );
    default:
      return assertNever(kind);
  }
}

export function TransientState({ children, kind }: TransientStateProps) {
  return (
    <div className={`transient-state transient-state--${kind}`}>
      <RouteIllustration kind={kind} />
      {children}
    </div>
  );
}

export type { RouteIllustrationKind };
