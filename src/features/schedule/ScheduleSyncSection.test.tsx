import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const schedule = vi.hoisted(() => ({
  getScheduleFeedStatus: vi.fn(),
  saveScheduleFeed: vi.fn(),
  removeScheduleFeed: vi.fn(),
}));

vi.mock('../../db/schedule', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../db/schedule')>(),
  ...schedule,
}));

import { ScheduleSyncSection } from './ScheduleSyncSection';

const householdId = '00000000-0000-0000-0000-000000000100';
const FEED = 'https://synthetic.7shifts.com/ical/test-only-token';

function connected(overrides: Record<string, unknown> = {}) {
  return {
    connected: true,
    urlHint: 'synthetic.7shifts.com · …oken',
    status: 'active',
    lastAttemptedAt: '2026-10-16T09:00:00.000Z',
    lastSyncedAt: '2026-10-16T09:00:00.000Z',
    lastErrorCode: null,
    lastEventCount: 6,
    updatedAt: '2026-10-16T08:00:00.000Z',
    ...overrides,
  };
}

function renderSection() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ScheduleSyncSection householdId={householdId} />
    </QueryClientProvider>,
  );
}

describe('ScheduleSyncSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    schedule.getScheduleFeedStatus.mockResolvedValue({ connected: false });
  });

  it('saves a pasted link and clears the field so it is never shown again', async () => {
    const user = userEvent.setup();
    schedule.saveScheduleFeed.mockResolvedValue(connected({ status: 'pending', lastSyncedAt: null, lastEventCount: null }));
    renderSection();

    expect(await screen.findByText('Not connected.')).toBeVisible();
    await user.type(screen.getByLabelText('Calendar Sync link'), FEED);
    await user.click(screen.getByRole('button', { name: 'Save link' }));

    expect(schedule.saveScheduleFeed).toHaveBeenCalledWith(householdId, FEED);
    expect(await screen.findByRole('status')).toHaveTextContent('Link saved. Planned shifts appear on Home after the next sync.');
    expect(screen.getByText('Waiting for the first sync.')).toBeVisible();
    expect(screen.getByLabelText('Replace Calendar Sync link')).toHaveValue('');
    expect(document.body).not.toHaveTextContent('test-only-token');
  });

  it('refuses a link that is not from 7shifts without sending it', async () => {
    const user = userEvent.setup();
    renderSection();

    await user.type(await screen.findByLabelText('Calendar Sync link'), 'https://calendar.example.com/feed.ics');
    await user.click(screen.getByRole('button', { name: 'Save link' }));

    expect(screen.getByRole('alert')).toHaveTextContent('Paste the Calendar Sync link from 7shifts');
    expect(schedule.saveScheduleFeed).not.toHaveBeenCalled();
  });

  it('shows the last sync in Edmonton time', async () => {
    schedule.getScheduleFeedStatus.mockResolvedValue(connected());
    renderSection();

    expect(await screen.findByText('synthetic.7shifts.com · …oken')).toBeVisible();
    expect(screen.getByText('Last synced Oct 16, 03:00 · 6 shifts in the feed.')).toBeVisible();
  });

  it('explains a department calendar error', async () => {
    schedule.getScheduleFeedStatus.mockResolvedValue(connected({ status: 'error', lastErrorCode: 'overlapping_events' }));
    renderSection();

    expect(await screen.findByText(/seems to include coworkers/)).toBeVisible();
  });

  it('says a blocked sync is not a problem with her link', async () => {
    schedule.getScheduleFeedStatus.mockResolvedValue(connected({ status: 'error', lastErrorCode: 'fetch_blocked' }));
    renderSection();

    expect(await screen.findByText(/7shifts is blocking TipLedger’s server. Your link is fine/)).toBeVisible();
  });

  it('asks before removing the link', async () => {
    const user = userEvent.setup();
    schedule.getScheduleFeedStatus.mockResolvedValue(connected());
    schedule.removeScheduleFeed.mockResolvedValue({ connected: false });
    renderSection();

    await user.click(await screen.findByRole('button', { name: 'Disconnect 7shifts' }));
    expect(schedule.removeScheduleFeed).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Remove link' }));

    await waitFor(() => expect(schedule.removeScheduleFeed).toHaveBeenCalledWith(householdId));
    expect(await screen.findByText('Not connected.')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Link removed. Planned shifts were cleared.');
  });
});
