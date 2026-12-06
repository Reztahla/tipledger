import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ShiftQueryError,
  getShift,
  restoreShift,
  shiftDetail,
  softDeleteShift,
  type ShiftDetails as ShiftDetailsRecord,
} from '../../db/shiftQueries';
import { useHousehold } from '../../app/HouseholdProvider';
import { formatLongDate, formatMoney, formatWeekday } from '../../ui/format';
import { MoneyFigure } from '../../ui/MoneyFigure';
import { TransientState } from '../../ui/RouteIllustration';
import { ShiftForm } from '../shifts/ShiftForm';
import { PROVENANCE_LABELS } from './provenance';

type ShiftDetailsProps = {
  shiftId: string;
  onAuthoritativeChange: (shiftId: string) => Promise<void>;
};

type RevisionMode = 'delete' | 'restore' | null;
type RevisionAttempt = { fingerprint: string; key: string };

function formatMinutes(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return `${String(hours).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
}

function roleLabel(roleKind: ShiftDetailsRecord['roleKind']): string {
  return roleKind === 'split' ? 'Split' : roleKind === 'normal' ? 'Normal' : 'Supervisor';
}

function createIdempotencyKey(): string {
  return globalThis.crypto.randomUUID();
}

export function ShiftDetails(props: ShiftDetailsProps) {
  return <ShiftDetailsSession key={props.shiftId} {...props} />;
}

function ShiftDetailsSession({ shiftId, onAuthoritativeChange }: ShiftDetailsProps) {
  const { householdId, userId } = useHousehold();
  const details = useQuery({
    queryKey: shiftDetail(householdId, shiftId),
    queryFn: () => getShift(shiftId),
  });
  const [editing, setEditing] = useState(false);
  const [revisionMode, setRevisionMode] = useState<RevisionMode>(null);
  const [reason, setReason] = useState('');
  const [revisionError, setRevisionError] = useState<string>();
  const [submittingRevision, setSubmittingRevision] = useState(false);
  const mountedRef = useRef(true);
  const shiftIdRef = useRef(shiftId);
  const generationRef = useRef(0);
  const pendingRevisionRef = useRef(false);
  const attemptRef = useRef<RevisionAttempt | undefined>(undefined);
  const onAuthoritativeChangeRef = useRef(onAuthoritativeChange);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    onAuthoritativeChangeRef.current = onAuthoritativeChange;
  }, [onAuthoritativeChange]);

  function currentFor(shift: ShiftDetailsRecord, generation: number): boolean {
    return mountedRef.current
      && generationRef.current === generation
      && shiftIdRef.current === shift.id;
  }

  if (details.isPending) {
    return (
      <TransientState kind="loading">
        <p role="status">Loading shift details…</p>
      </TransientState>
    );
  }
  if (!details.data || (details.isError && !editing)) {
    return (
      <TransientState kind="error">
        <p role="alert">Unable to load this shift. Please try again.</p>
      </TransientState>
    );
  }

  const shift = details.data;
  // A shift entered here has no source tag.
  const source = shift.provenance === 'manual' ? null : PROVENANCE_LABELS[shift.provenance];
  const reasonLabel = revisionMode === 'delete' ? 'Delete reason' : 'Restore reason';
  const confirmLabel = revisionMode === 'delete' ? 'Confirm delete' : 'Confirm restore';

  function openRevision(mode: Exclude<RevisionMode, null>) {
    if (pendingRevisionRef.current) {
      return;
    }
    attemptRef.current = undefined;
    setRevisionMode(mode);
    setReason('');
    setRevisionError(undefined);
  }

  async function saveRevision() {
    const normalizedReason = reason.trim();
    const mode = revisionMode;
    if (!mode || pendingRevisionRef.current) {
      return;
    }
    if (!normalizedReason) {
      setRevisionError(`A ${mode} reason is required.`);
      return;
    }

    const generation = generationRef.current;
    const fingerprint = JSON.stringify({
      shiftId: shift.id,
      expectedVersion: shift.version,
      mode,
      reason: normalizedReason,
    });
    const key = attemptRef.current?.fingerprint === fingerprint
      ? attemptRef.current.key
      : createIdempotencyKey();
    attemptRef.current = { fingerprint, key };
    pendingRevisionRef.current = true;
    setSubmittingRevision(true);
    setRevisionError(undefined);

    try {
      const command = {
        shiftId: shift.id,
        expectedVersion: shift.version,
        reason: normalizedReason,
        idempotencyKey: key,
      };
      if (mode === 'delete') {
        await softDeleteShift(command);
      } else {
        await restoreShift(command);
      }
      attemptRef.current = undefined;
      if (!currentFor(shift, generation)) {
        return;
      }
      setRevisionMode(null);
      setReason('');
      await onAuthoritativeChangeRef.current(shift.id);
    } catch (error) {
      if (error instanceof ShiftQueryError && error.kind !== 'unknown') {
        attemptRef.current = undefined;
      }
      if (!currentFor(shift, generation)) {
        return;
      }
      if (error instanceof ShiftQueryError && error.kind === 'stale-version') {
        await details.refetch();
        if (!currentFor(shift, generation)) {
          return;
        }
      }
      setRevisionError(
        error instanceof ShiftQueryError
          ? error.message
          : 'Unable to confirm that this revision was saved. Please retry.',
      );
    } finally {
      if (currentFor(shift, generation)) {
        pendingRevisionRef.current = false;
        setSubmittingRevision(false);
      }
    }
  }

  if (editing) {
    return (
      <section aria-label="Edit shift" className="shift-details">
        <ShiftForm
          authenticatedUserId={userId}
          householdId={shift.householdId}
          initialShift={shift}
          onReloadShift={async () => {
            const result = await details.refetch({ throwOnError: true });
            if (!result.data) throw new Error('Unable to load this shift.');
            return result.data;
          }}
          onSaved={async (saved) => {
            if (!currentFor(shift, generationRef.current) || saved.id !== shift.id) {
              return;
            }
            setEditing(false);
            await onAuthoritativeChangeRef.current(saved.id);
          }}
        />
      </section>
    );
  }

  return (
    <section aria-labelledby="shift-details-heading" className="shift-details">
      <header className="shift-details__header">
        {/* The date is the visible title; the heading names the layer for screen readers. */}
        <h2 className="sr-only" id="shift-details-heading">Shift details</h2>
        <p className="shift-details__date">{formatWeekday(shift.workDate)}, {formatLongDate(shift.workDate)}</p>
        <div className="tag-row">
          <span className={`role-tag role-tag--${shift.roleKind}`}>{roleLabel(shift.roleKind)}</span>
          {source ? <span className="source-tag">{source}</span> : null}
          {shift.status === 'active' ? null : <span className="status-tag">Deleted</span>}
        </div>
      </header>
      <div className="shift-details__total">
        <span>Net recorded earnings</span>
        <strong><MoneyFigure cents={shift.netRecordedEarningsCents} /></strong>
      </div>
      <dl className="detail-list">
        <div><dt>Due back</dt><dd className="detail-list__owed">{formatMoney(shift.dueBackCents)}</dd></div>
        <div><dt>Cash kept</dt><dd>{formatMoney(shift.cashCents)}</dd></div>
        <div><dt>Total tips</dt><dd>{formatMoney(shift.totalTipCents)}</dd></div>
        <div><dt>Gross wage</dt><dd>{formatMoney(shift.grossWageCents)}</dd></div>
        <div><dt>Deduction</dt><dd>{shift.deductionCents > 0 ? `${formatMoney(shift.deductionCents)}: ${shift.deductionReason}` : 'No deduction'}</dd></div>
        <div><dt>Net wage</dt><dd>{formatMoney(shift.netWageCents)}</dd></div>
      </dl>
      <h3 className="shift-details__subheading">Segments</h3>
      <ul className="segment-list">
        {shift.segments.map((segment) => (
          <li key={segment.id}>
            <span className="segment-list__time">{formatMinutes(segment.startMinute)}–{formatMinutes(segment.endMinute)}</span>
            <span className="segment-list__rate">{segment.role === 'normal' ? 'Normal' : 'Supervisor'} at {formatMoney(segment.rateCentsPerHour)}/hr</span>
          </li>
        ))}
      </ul>
      {shift.note ? <p className="shift-details__note">Note: {shift.note}</p> : null}
      {shift.status === 'active' ? (
        <div className="action-row">
          <button className="button-secondary" onClick={() => setEditing(true)} type="button">Edit shift</button>
          <button className="button-danger" onClick={() => openRevision('delete')} type="button">Delete shift</button>
        </div>
      ) : (
        <div className="action-row">
          <button className="button-secondary" onClick={() => openRevision('restore')} type="button">Restore shift</button>
        </div>
      )}
      {revisionMode ? (
        <section aria-label={`${revisionMode} shift`} className="revision-form">
          <label className="field">
            <span className="field__label">{reasonLabel}</span>
            <textarea
              disabled={submittingRevision}
              onChange={(event) => {
                attemptRef.current = undefined;
                setRevisionError(undefined);
                setReason(event.target.value);
              }}
              value={reason}
            />
          </label>
          {revisionError ? <p role="alert">{revisionError}</p> : null}
          <button
            className={revisionMode === 'delete' ? 'button-danger button-danger--solid' : 'button-primary'}
            disabled={submittingRevision}
            onClick={() => void saveRevision()}
            type="button"
          >
            {confirmLabel}
          </button>
        </section>
      ) : null}
    </section>
  );
}
