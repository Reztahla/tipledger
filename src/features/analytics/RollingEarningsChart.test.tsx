import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { RollingEarningsChart } from './RollingEarningsChart';
import { CHART_HEIGHT, chartBars, nearestPointIndex } from './rollingEarnings';

const points = [
  { date: '2026-08-01', netRecordedEarningsCents: 3_000 },
  { date: '2026-08-02', netRecordedEarningsCents: -125 },
  { date: '2026-08-31', netRecordedEarningsCents: 900_719_925_474_099 },
];

describe('nearestPointIndex', () => {
  it('clamps pointer positions to the nearest valid point', () => {
    expect(nearestPointIndex(50, 100, 300, 3)).toBe(0);
    expect(nearestPointIndex(250, 100, 300, 3)).toBe(1);
    expect(nearestPointIndex(450, 100, 300, 3)).toBe(2);
    expect(nearestPointIndex(250, 100, 0, 3)).toBe(0);
    expect(nearestPointIndex(250, 100, 300, 1)).toBe(0);
  });
});

describe('chartBars', () => {
  it('keeps the zero line and zero-dollar bars at the bottom when nothing was earned', () => {
    const { bars, zeroY } = chartBars([
      { date: '2026-08-01', netRecordedEarningsCents: 0 },
      { date: '2026-08-02', netRecordedEarningsCents: 0 },
    ]);

    expect(zeroY).toBeGreaterThan(CHART_HEIGHT / 2);
    for (const bar of bars) {
      expect(bar.y + bar.height).toBeCloseTo(zeroY);
    }
  });

  it('draws losses down from a zero line at the top', () => {
    const { bars, zeroY } = chartBars([{ date: '2026-08-01', netRecordedEarningsCents: -500 }]);

    expect(zeroY).toBeLessThan(CHART_HEIGHT / 2);
    expect(bars[0]?.y).toBeCloseTo(zeroY);
  });
});

describe('RollingEarningsChart', () => {
  it('selects exact rolling values by keyboard without leaving the data range', async () => {
    const user = userEvent.setup();
    render(<RollingEarningsChart points={points} />);
    const scrubber = screen.getByRole('slider', { name: 'Inspect rolling earnings' });

    expect(scrubber).toHaveAttribute('aria-valuenow', '2');
    expect(screen.getByRole('status')).toHaveTextContent('Aug 31 · $9,007,199,254,740.99');

    scrubber.focus();
    await user.keyboard('{Home}{ArrowRight}{ArrowRight}{ArrowRight}');
    expect(screen.getByRole('status')).toHaveTextContent('Aug 31 · $9,007,199,254,740.99');
    expect(scrubber).toHaveAttribute('aria-valuenow', '2');

    await user.keyboard('{ArrowLeft}');
    expect(screen.getByRole('status')).toHaveTextContent('Aug 2 · -$1.25');
    await user.keyboard('{Home}');
    expect(screen.getByRole('status')).toHaveTextContent('Aug 1 · $30.00');
    await user.keyboard('{End}{ArrowRight}');
    expect(scrubber).toHaveAttribute('aria-valuenow', '2');
  });

  it('selects the nearest point by tap or horizontal drag and keeps exact fallback values', () => {
    render(<RollingEarningsChart points={points} />);
    const scrubber = screen.getByRole('slider', { name: 'Inspect rolling earnings' });
    const plot = scrubber.closest('.rolling-earnings__plot');
    expect(plot).toContainElement(document.querySelector('.rolling-earnings__chart'));
    expect(plot).toContainElement(document.querySelector('.rolling-earnings__interaction'));
    Object.defineProperty(scrubber, 'getBoundingClientRect', {
      value: () => ({ left: 100, width: 300, top: 0, right: 400, bottom: 180, height: 180, x: 100, y: 0, toJSON: () => ({}) }),
    });

    fireEvent.pointerDown(scrubber, { clientX: 400, pointerId: 1 });
    expect(screen.getByRole('status')).toHaveTextContent('Aug 31 · $9,007,199,254,740.99');
    fireEvent.pointerMove(scrubber, { clientX: 100, pointerId: 1 });
    expect(screen.getByRole('status')).toHaveTextContent('Aug 1 · $30.00');
    fireEvent.pointerUp(scrubber, { clientX: 100, pointerId: 1 });

    const table = screen.getByRole('table', { name: 'Exact rolling earnings values' });
    expect(within(table).getByText('-$1.25')).toBeVisible();
    expect(within(table).getByText('$9,007,199,254,740.99')).toBeVisible();
    const tableRegion = screen.getByRole('region', { name: 'Exact rolling earnings values table' });
    expect(tableRegion).toHaveAttribute('tabindex', '0');
    expect(tableRegion).toContainElement(table);
  });

  it('keeps a single zero point selectable at both edges', async () => {
    const user = userEvent.setup();
    render(<RollingEarningsChart points={[{ date: '2026-08-09', netRecordedEarningsCents: 0 }]} />);
    const scrubber = screen.getByRole('slider', { name: 'Inspect rolling earnings' });

    scrubber.focus();
    await user.keyboard('{ArrowLeft}{ArrowRight}{Home}{End}');
    expect(scrubber).toHaveAttribute('aria-valuemin', '0');
    expect(scrubber).toHaveAttribute('aria-valuemax', '0');
    expect(scrubber).toHaveAttribute('aria-valuenow', '0');
    expect(screen.getByRole('status')).toHaveTextContent('Aug 9 · $0.00');
  });

  it('renders an explicit empty state', () => {
    render(<RollingEarningsChart points={[]} />);

    expect(screen.getByText('No earnings to chart for this period.')).toBeVisible();
    expect(screen.queryByRole('slider', { name: 'Inspect rolling earnings' })).not.toBeInTheDocument();
  });
});
