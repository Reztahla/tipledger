import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubResizeObserver } from '../../test/stubResizeObserver';

vi.mock('echarts-for-react', () => ({
  default: ({ style }: { style?: React.CSSProperties }) => <div data-testid="interactive-chart" style={style} />,
}));

import { EChartsPanel } from './EChartsPanel';

describe('EChartsPanel mobile containment', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the interactive chart at full contained width from 393px through 320px', async () => {
    stubResizeObserver();
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 393 });

    render(
      <EChartsPanel
        option={{}}
        title="Contained chart"
      >
        <table aria-label="Exact values"><tbody><tr><td>CAD $1.00</td></tr></tbody></table>
      </EChartsPanel>,
    );

    const chart = await screen.findByTestId('interactive-chart');
    expect(chart).toHaveStyle({ height: '320px', maxWidth: '100%', width: '100%' });
    expect(screen.getByRole('heading', { name: 'Contained chart' })).toBeVisible();

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 320 });
    window.dispatchEvent(new Event('resize'));

    expect(chart).toHaveStyle({ height: '320px', maxWidth: '100%', width: '100%' });
    expect(screen.getByRole('table', { name: 'Exact values' })).toBeVisible();
  });
});

describe('EChartsPanel empty state', () => {
  it('shows the empty message in place of the table, and the table once there is data', () => {
    const table = <table aria-label="Exact values"><tbody><tr><td>CAD $1.00</td></tr></tbody></table>;
    const { rerender } = render(
      <EChartsPanel emptyMessage="No payout activity for this period." option={{}} title="Payout status">
        {table}
      </EChartsPanel>,
    );

    expect(screen.getByText('No payout activity for this period.')).toBeVisible();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    // Without ResizeObserver the panel shows its fallback, which mustn't point to a table it hides.
    expect(screen.getByRole('status')).toHaveTextContent(/^Interactive chart unavailable\.$/);

    rerender(
      <EChartsPanel option={{}} title="Payout status">
        {table}
      </EChartsPanel>,
    );

    expect(screen.queryByText('No payout activity for this period.')).not.toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Exact values' })).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Interactive chart unavailable; use the labelled data table below.');
  });
});
