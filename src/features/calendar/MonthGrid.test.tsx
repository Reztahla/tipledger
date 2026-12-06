import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MonthGrid } from './MonthGrid';

describe('MonthGrid accessibility and narrow viewport structure', () => {
  it('keeps exactly seven Sunday-first columns and 42 bounded day cells at a 320px viewport', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 320 });
    render(
      <MonthGrid
        month="2024-02"
        onSelectShift={vi.fn()}
        shifts={[]}
      />,
    );

    const grid = screen.getByRole('grid', { name: 'Calendar month grid' });
    expect(within(grid).getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
      'Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat',
    ]);
    expect(within(grid).getAllByRole('row')).toHaveLength(7);
    expect(within(grid).getAllByRole('gridcell')).toHaveLength(42);
    expect(within(grid).getByRole('button', { name: /February 29, 2024, no shifts/ })).toBeVisible();
    expect(grid).toHaveClass('month-grid');
  });

  it('keeps exact negative safe-integer tips and a split marker visible and accessible', () => {
    render(
      <MonthGrid
        month="2024-02"
        onSelectShift={vi.fn()}
        shifts={[
          {
            id: '00000000-0000-0000-0000-000000000200',
            workDate: '2024-02-29',
            status: 'active',
            durationMinutes: 60,
            grossWageCents: 1000,
            totalTipCents: -900_719_925_474_099,
            netRecordedEarningsCents: -900_719_925_473_099,
            version: 1,
            roleKind: 'split',
            corrected: false,
            payoutState: 'outstanding',
            provenance: 'manual',
          },
          {
            id: '00000000-0000-0000-0000-000000000201',
            workDate: '2024-02-28',
            status: 'active',
            durationMinutes: 60,
            grossWageCents: 1000,
            totalTipCents: 0,
            netRecordedEarningsCents: 1000,
            version: 1,
            roleKind: 'normal',
            corrected: false,
            payoutState: 'settled',
            provenance: 'manual',
          },
        ]}
      />,
    );

    const grid = screen.getByRole('grid', { name: 'Calendar month grid' });
    expect(within(grid).getByRole('button', {
      name: /February 29, 2024, Total tips CAD -\$9,007,199,254,740\.99, Split/,
    })).toBeVisible();
    expect(within(grid).getByText('-$9,007,199,254,740.99')).toBeVisible();
    expect(within(grid).getByText('Split')).toBeVisible();
    expect(within(grid).getByRole('button', {
      name: /February 28, 2024, Total tips CAD \$0\.00, Normal/,
    })).toBeVisible();
    expect(within(grid).getByText('$0.00')).toBeVisible();
  });
});

function swipe(element: HTMLElement, start: { x: number; y: number }, end: { x: number; y: number }) {
  fireEvent.touchStart(element, {
    touches: [{ identifier: 1, clientX: start.x, clientY: start.y }],
  });
  fireEvent.touchMove(element, {
    touches: [{ identifier: 1, clientX: end.x, clientY: end.y }],
  });
  fireEvent.touchEnd(element, {
    changedTouches: [{ identifier: 1, clientX: end.x, clientY: end.y }],
  });
}

describe('MonthGrid horizontal touch swipe', () => {
  const originalMatchMedia = window.matchMedia;

  afterEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  });

  function mockReducedMotion(matches: boolean) {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)' ? matches : false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  }

  it('navigates to next month on >= 50px left swipe and previous month on >= 50px right swipe', () => {
    mockReducedMotion(false);
    const onChangeMonth = vi.fn();
    render(
      <MonthGrid
        month="2026-08"
        onChangeMonth={onChangeMonth}
        onSelectShift={vi.fn()}
        shifts={[]}
      />,
    );

    const grid = screen.getByRole('grid', { name: 'Calendar month grid' });
    swipe(grid, { x: 200, y: 100 }, { x: 150, y: 108 });
    expect(onChangeMonth).toHaveBeenNthCalledWith(1, 1);

    swipe(grid, { x: 100, y: 100 }, { x: 150, y: 95 });
    expect(onChangeMonth).toHaveBeenNthCalledWith(2, -1);
  });

  it('ignores short swipes (< 50px), vertically dominant gestures, and multi-touch', () => {
    mockReducedMotion(false);
    const onChangeMonth = vi.fn();
    render(
      <MonthGrid
        month="2026-08"
        onChangeMonth={onChangeMonth}
        onSelectShift={vi.fn()}
        shifts={[]}
      />,
    );

    const grid = screen.getByRole('grid', { name: 'Calendar month grid' });
    swipe(grid, { x: 200, y: 100 }, { x: 151, y: 100 });
    swipe(grid, { x: 200, y: 100 }, { x: 140, y: 170 });

    fireEvent.touchStart(grid, {
      touches: [
        { identifier: 1, clientX: 200, clientY: 100 },
        { identifier: 2, clientX: 240, clientY: 100 },
      ],
    });
    fireEvent.touchEnd(grid, {
      changedTouches: [{ identifier: 1, clientX: 100, clientY: 100 }],
    });

    expect(onChangeMonth).not.toHaveBeenCalled();
  });

  it('respects prefers-reduced-motion by disabling drag transform and transition while keeping swipe navigation', () => {
    mockReducedMotion(true);
    const onChangeMonth = vi.fn();
    render(
      <MonthGrid
        month="2026-08"
        onChangeMonth={onChangeMonth}
        onSelectShift={vi.fn()}
        shifts={[]}
      />,
    );

    const grid = screen.getByRole('grid', { name: 'Calendar month grid' });
    fireEvent.touchStart(grid, { touches: [{ identifier: 1, clientX: 200, clientY: 100 }] });
    fireEvent.touchMove(grid, { touches: [{ identifier: 1, clientX: 140, clientY: 102 }] });
    expect(grid.style.transform).toBe('');
    expect(grid.style.transition).toBe('');

    fireEvent.touchEnd(grid, { changedTouches: [{ identifier: 1, clientX: 140, clientY: 102 }] });
    expect(onChangeMonth).toHaveBeenCalledWith(1);
  });

  it('keeps prev/next month buttons working and triggers them on swipe when onChangeMonth is omitted', () => {
    mockReducedMotion(false);
    const onPrev = vi.fn();
    const onNext = vi.fn();
    render(
      <section className="card calendar-month">
        <button aria-label="Previous month" onClick={onPrev} type="button">Prev</button>
        <button aria-label="Next month" onClick={onNext} type="button">Next</button>
        <MonthGrid month="2026-08" onSelectShift={vi.fn()} shifts={[]} />
      </section>,
    );

    const grid = screen.getByRole('grid', { name: 'Calendar month grid' });
    swipe(grid, { x: 220, y: 100 }, { x: 140, y: 104 });
    expect(onNext).toHaveBeenCalledTimes(1);

    swipe(grid, { x: 100, y: 100 }, { x: 170, y: 105 });
    expect(onPrev).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Previous month' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next month' }));
    expect(onPrev).toHaveBeenCalledTimes(2);
    expect(onNext).toHaveBeenCalledTimes(2);
  });
});
