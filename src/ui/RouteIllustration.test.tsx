import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RouteIllustration, TransientState } from './RouteIllustration';

describe('RouteIllustration', () => {
  it('keeps illustrations decorative while preserving the status or alert copy', () => {
    const { rerender } = render(
      <TransientState kind="loading">
        <p role="status">Loading household report…</p>
      </TransientState>,
    );

    expect(screen.getByRole('status')).toHaveTextContent('Loading household report…');
    expect(document.querySelector('svg.route-illustration')).not.toBeNull();
    expect(document.querySelector('svg.route-illustration')).toHaveAttribute('aria-hidden', 'true');

    rerender(
      <TransientState kind="error">
        <p role="alert">Unable to load the home report. Please refresh.</p>
      </TransientState>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Unable to load the home report. Please refresh.');

    rerender(
      <TransientState kind="empty">
        <p>No shifts recorded in this period.</p>
      </TransientState>,
    );
    expect(screen.getByText('No shifts recorded in this period.')).toBeVisible();
  });

  it('renders each illustration kind without exposing a name', () => {
    const { rerender } = render(<RouteIllustration kind="empty" />);
    expect(document.querySelector('svg.route-illustration')).toHaveAttribute('aria-hidden', 'true');
    rerender(<RouteIllustration kind="error" />);
    expect(document.querySelectorAll('svg.route-illustration')).toHaveLength(1);
    rerender(<RouteIllustration kind="loading" />);
    expect(document.querySelectorAll('svg.route-illustration')).toHaveLength(1);
  });
});
