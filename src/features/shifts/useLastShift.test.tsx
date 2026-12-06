import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const shiftQueries = vi.hoisted(() => ({ listShiftDetails: vi.fn() }));

vi.mock('../../db/shiftQueries', () => shiftQueries);

import { useLastShift } from './useLastShift';

const householdId = '00000000-0000-0000-0000-000000000100';

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

describe('useLastShift', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    shiftQueries.listShiftDetails.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('looks for active shifts over the last 60 days, ending on today’s work date', async () => {
    vi.setSystemTime(new Date('2026-08-08T18:00:00.000Z'));
    const { result } = renderHook(() => useLastShift(householdId, true), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toBeNull();
    expect(shiftQueries.listShiftDetails).toHaveBeenCalledWith({
      householdId,
      startDate: '2026-06-10',
      endDate: '2026-08-08',
      roles: [],
      payoutState: 'all',
      provenance: 'all',
      status: 'active',
    });
  });

  it('ends on the previous day before the 06:00 rollover', async () => {
    // 01:30 MDT on Sunday, right after a Saturday closing shift.
    vi.setSystemTime(new Date('2026-08-09T07:30:00.000Z'));
    const { result } = renderHook(() => useLastShift(householdId, true), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(shiftQueries.listShiftDetails).toHaveBeenCalledWith(expect.objectContaining({ startDate: '2026-06-10', endDate: '2026-08-08' }));
  });

  it('reads nothing when it is not needed', () => {
    renderHook(() => useLastShift(householdId, false), { wrapper });

    expect(shiftQueries.listShiftDetails).not.toHaveBeenCalled();
  });
});
