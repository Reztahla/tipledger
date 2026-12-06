import { FormEvent, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getScheduleFeedStatus,
  isSevenShiftsFeedLink,
  removeScheduleFeed,
  saveScheduleFeed,
  type ScheduleFeedStatus,
} from '../../db/schedule';
import { edmontonFormat } from '../../domain/edmontonTime';

type ScheduleSyncSectionProps = {
  householdId: string;
};

const ERROR_MESSAGES: Record<string, string> = {
  feed_link_missing: 'The saved link is missing. Paste it again.',
  fetch_failed: 'Couldn’t reach 7shifts. TipLedger will try again.',
  fetch_blocked: '7shifts is blocking TipLedger’s server. Your link is fine; nothing needs to change on your phone.',
  http_error: '7shifts refused the link. It may have changed, so paste a fresh one.',
  redirect_rejected: '7shifts sent the request somewhere unexpected, so it was stopped.',
  too_large: 'The calendar is larger than expected. Check that it has only your shifts.',
  too_many_events: 'The calendar is larger than expected. Check that it has only your shifts.',
  not_icalendar: 'The link didn’t return a calendar. Paste a fresh Calendar Sync link.',
  overlapping_events: 'This calendar has overlapping shifts, so it seems to include coworkers. Choose a link with only your shifts.',
  apply_failed: 'The schedule couldn’t be saved. TipLedger will try again.',
};

const SYNC_TIME = edmontonFormat({
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function statusLine(status: Extract<ScheduleFeedStatus, { connected: true }>): string {
  if (status.status === 'pending') {
    return 'Waiting for the first sync.';
  }
  if (status.status === 'error') {
    return ERROR_MESSAGES[status.lastErrorCode ?? ''] ?? 'The last sync failed. TipLedger will try again.';
  }
  const synced = status.lastSyncedAt ? SYNC_TIME.format(new Date(status.lastSyncedAt)) : 'recently';
  const count = status.lastEventCount ?? 0;
  return `Last synced ${synced} · ${count} ${count === 1 ? 'shift' : 'shifts'} in the feed.`;
}

export function ScheduleSyncSection({ householdId }: ScheduleSyncSectionProps) {
  const queryClient = useQueryClient();
  const [link, setLink] = useState('');
  const [message, setMessage] = useState<{ text: string; kind: 'status' | 'alert' }>();
  const [busy, setBusy] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const status = useQuery({
    queryKey: ['settings', 'schedule-feed', householdId],
    queryFn: () => getScheduleFeedStatus(householdId),
  });

  async function refresh(next: ScheduleFeedStatus): Promise<void> {
    queryClient.setQueryData(['settings', 'schedule-feed', householdId], next);
    await queryClient.invalidateQueries({ queryKey: ['planned-shifts', householdId] });
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!isSevenShiftsFeedLink(link)) {
      setMessage({ text: 'Paste the Calendar Sync link from 7shifts. It starts with https:// or webcal://.', kind: 'alert' });
      return;
    }
    setBusy(true);
    setMessage(undefined);
    try {
      await refresh(await saveScheduleFeed(householdId, link));
      setLink('');
      setMessage({ text: 'Link saved. Planned shifts appear on Home after the next sync.', kind: 'status' });
    } catch (error) {
      setMessage({ text: error instanceof Error ? error.message : 'Unable to save this link.', kind: 'alert' });
    } finally {
      setBusy(false);
    }
  }

  async function remove(): Promise<void> {
    setBusy(true);
    setMessage(undefined);
    try {
      await refresh(await removeScheduleFeed(householdId));
      setConfirmingRemove(false);
      setMessage({ text: 'Link removed. Planned shifts were cleared.', kind: 'status' });
    } catch (error) {
      setMessage({ text: error instanceof Error ? error.message : 'Unable to remove the link.', kind: 'alert' });
    } finally {
      setBusy(false);
    }
  }

  const connected = status.data?.connected ? status.data : undefined;

  return (
    <section aria-labelledby="schedule-sync-heading" className="settings-section schedule-sync">
      <h2 id="schedule-sync-heading">7shifts schedule</h2>
      {status.isPending ? <p className="card__caption" role="status">Loading schedule sync…</p> : null}
      {status.isError ? <p role="alert">Unable to load schedule sync. Please refresh.</p> : null}
      {connected ? (
        <div className="schedule-sync__status">
          <p><strong>Connected</strong> <span className="schedule-sync__hint">{connected.urlHint}</span></p>
          <p className={connected.status === 'error' ? 'schedule-sync__error' : 'card__caption'}>{statusLine(connected)}</p>
        </div>
      ) : null}
      {status.data && !status.data.connected ? <p className="card__caption">Not connected.</p> : null}
      <form className="schedule-sync__form" onSubmit={(event) => void submit(event)}>
        <label className="field">
          <span className="field__label">{connected ? 'Replace Calendar Sync link' : 'Calendar Sync link'}</span>
          <input
            autoCapitalize="off"
            autoComplete="off"
            disabled={busy}
            inputMode="url"
            onChange={(event) => setLink(event.target.value)}
            spellCheck={false}
            type="url"
            value={link}
          />
        </label>
        <button className="button-primary" disabled={busy || link.trim().length === 0} type="submit">
          {busy ? 'Saving link…' : connected ? 'Replace link' : 'Save link'}
        </button>
      </form>
      {connected && !confirmingRemove ? (
        <button className="quiet-button quiet-button--danger" disabled={busy} onClick={() => setConfirmingRemove(true)} type="button">
          Disconnect 7shifts
        </button>
      ) : null}
      {connected && confirmingRemove ? (
        <div className="schedule-sync__confirm" role="group" aria-label="Confirm disconnect">
          <p>Remove the link and clear planned shifts? Saved shifts are not affected.</p>
          <button className="button-secondary" disabled={busy} onClick={() => void remove()} type="button">Remove link</button>
          <button className="quiet-button" disabled={busy} onClick={() => setConfirmingRemove(false)} type="button">Keep it</button>
        </div>
      ) : null}
      {message ? <p role={message.kind}>{message.text}</p> : null}
    </section>
  );
}
