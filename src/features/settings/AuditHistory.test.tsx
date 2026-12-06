import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { AuditHistory } from './AuditHistory';

describe('AuditHistory', () => {
  it('keeps raw JSON behind an explicit disclosure on a phone-sized summary', async () => {
    const user = userEvent.setup();
    render(
      <AuditHistory
        events={[{
          id: '00000000-0000-0000-0000-000000000301',
          entityId: '00000000-0000-0000-0000-000000000202',
          entityType: 'shift',
          operation: 'update',
          createdAt: '2026-09-04T18:00:00.000Z',
          actor: { id: '00000000-0000-0000-0000-000000000002', displayName: 'Editor' },
          reason: null,
          beforeState: { due_back_cents: 1200 },
          afterState: { due_back_cents: 1600 },
        }]}
        hasMore={false}
        isLoadingOlder={false}
        onLoadOlder={vi.fn()}
      />,
    );

    expect(screen.getByText('shift update')).toBeVisible();
    const stamp = screen.getByText((_, node) => node?.tagName === 'TIME');
    expect(stamp).toHaveAttribute('dateTime', '2026-09-04T18:00:00.000Z');
    expect(stamp).toHaveTextContent('Sep 4, 2026, 12:00 MDT');
    const disclosure = screen.getByText('Show before and after JSON').closest('details');
    expect(disclosure).not.toHaveAttribute('open');
    await user.click(screen.getByText('Show before and after JSON'));
    expect(disclosure).toHaveAttribute('open');
    expect(screen.getAllByText(/due_back_cents/).length).toBeGreaterThan(0);
  });

  it('shows audit times in Edmonton time, labelled MST or MDT as the clocks then were', () => {
    const event = (id: string, createdAt: string) => ({
      id,
      entityId: '00000000-0000-0000-0000-000000000202',
      entityType: 'shift',
      operation: 'create',
      createdAt,
      actor: { id: '00000000-0000-0000-0000-000000000002', displayName: 'Editor' },
      reason: null,
      beforeState: null,
      afterState: { workDate: '2026-10-15' },
    });
    render(
      <AuditHistory
        events={[
          // 23:30 on a Thursday in Edmonton is already Friday in UTC.
          event('00000000-0000-0000-0000-000000000311', '2026-10-16T05:30:00.000Z'),
          event('00000000-0000-0000-0000-000000000312', '2026-12-01T12:00:00.000Z'),
          event('00000000-0000-0000-0000-000000000313', '2026-02-01T12:00:00.000Z'),
        ]}
        hasMore={false}
        isLoadingOlder={false}
        onLoadOlder={vi.fn()}
      />,
    );

    const stamps = screen.getAllByText((_, node) => node?.tagName === 'TIME');
    // Alberta stays on UTC−6 from November 2026, so December reads MDT.
    expect(stamps.map((stamp) => stamp.textContent)).toEqual([
      'Oct 15, 2026, 23:30 MDT',
      'Dec 1, 2026, 06:00 MDT',
      'Feb 1, 2026, 05:00 MST',
    ]);
  });
});
