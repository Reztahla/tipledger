import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { parseCadCents } from '../shifts/shiftFormSchema';
import { LEDGER_COMMAND_TRANSPORT_SCHEMA, recordLedgerTransaction } from '../../db/payouts';
import { currentAuthGeneration } from '../../auth/sessionGeneration';
import { forgetPendingPayout, readPendingPayout, rememberPendingPayout } from '../../auth/pendingPayoutStorage';
import { chosenDueBackCents, targetableShifts, type TargetClaim } from '../../domain/payoutTargets';
import { findAutoMatchShiftSets, type AutoMatchCandidate } from '../../domain/payoutAutoMatch';
import type { LedgerCommand } from '../../domain/types';
import { edmontonToday } from '../../domain/edmontonTime';
import { formatMediumDate, formatMoney } from '../../ui/format';

type PayoutFormProps = {
  householdId: string;
  ledgerStarted: boolean;
  allocationKnown: boolean;
  /** What is owed, from get_payout_allocations. Without it a payout settles the oldest due-back first. */
  claims?: readonly TargetClaim[];
  onAuthoritativeRefresh: () => void;
  onRecorded: () => void;
};

type EntryKind = 'opening' | 'payout' | 'adjustment';
type ApplyTo = 'oldest' | 'chosen';

const COPY: Record<EntryKind, { heading: string; amount: string; submit: string; recorded: string }> = {
  opening: { heading: 'Start ledger', amount: 'Opening balance', submit: 'Save opening balance', recorded: 'Opening balance saved.' },
  payout: { heading: 'Record payout', amount: 'Amount', submit: 'Record payout', recorded: 'Payout recorded.' },
  adjustment: { heading: 'Record payout', amount: 'Amount', submit: 'Record adjustment', recorded: 'Adjustment recorded.' },
};

function createIdempotencyKey(): string {
  return globalThis.crypto.randomUUID();
}

function parseRequiredCad(value: string): { cents: number } | { error: string } {
  if (value.trim() === '') {
    return { error: 'Enter a CAD amount.' };
  }
  return parseCadCents(value);
}

function parseSignedCad(value: string): { cents: number } | { error: string } {
  const trimmed = value.trim();
  if (trimmed === '') {
    return { error: 'Enter a signed CAD amount.' };
  }
  const negative = trimmed.startsWith('-');
  const parsed = parseCadCents(negative ? trimmed.slice(1) : trimmed);
  if ('error' in parsed) {
    return { error: 'Enter a signed CAD amount with up to 2 decimal places.' };
  }
  return { cents: negative ? -parsed.cents : parsed.cents };
}

function errorKind(error: unknown): 'invalid-command' | 'rejected' | 'unknown' {
  if (typeof error === 'object' && error !== null && 'kind' in error) {
    const kind = (error as { kind?: unknown }).kind;
    if (kind === 'invalid-command' || kind === 'rejected' || kind === 'unknown') {
      return kind;
    }
  }
  return 'unknown';
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : 'Unable to confirm that this payout was recorded. Please retry.';
}

function formatMatchLabel(candidate: AutoMatchCandidate): string {
  return candidate.shifts.map((shift) => `${formatMediumDate(shift.effectiveDate)}: ${formatMoney(shift.remainingCents)} remaining`).join(' · ');
}

export function PayoutForm({ householdId, ledgerStarted, allocationKnown, claims, onAuthoritativeRefresh, onRecorded }: PayoutFormProps) {
  const targetListId = useId();
  const [kind, setKind] = useState<EntryKind>(ledgerStarted ? 'payout' : 'opening');
  const [effectiveDate, setEffectiveDate] = useState(edmontonToday);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [applyTo, setApplyTo] = useState<ApplyTo>('oldest');
  const [chosenShiftIds, setChosenShiftIds] = useState<ReadonlySet<string>>(() => new Set());
  const [reviewingMatches, setReviewingMatches] = useState(false);
  const [fieldError, setFieldError] = useState<string>();
  const [requestError, setRequestError] = useState<string>();
  const [pending, setPending] = useState(false);
  const [recorded, setRecorded] = useState<EntryKind>();
  const [retryCommand, setRetryCommand] = useState<LedgerCommand | undefined>(() => {
    const saved = LEDGER_COMMAND_TRANSPORT_SCHEMA.safeParse(readPendingPayout());
    return saved.success && saved.data.householdId === householdId ? saved.data : undefined;
  });
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  const onRecordedRef = useRef(onRecorded);
  const onAuthoritativeRefreshRef = useRef(onAuthoritativeRefresh);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    onRecordedRef.current = onRecorded;
    onAuthoritativeRefreshRef.current = onAuthoritativeRefresh;
  }, [onAuthoritativeRefresh, onRecorded]);

  const shifts = useMemo(
    () => (claims ? targetableShifts(claims, effectiveDate, chosenShiftIds) : []),
    [claims, effectiveDate, chosenShiftIds],
  );
  const chosenTotalCents = useMemo(() => chosenDueBackCents(shifts, chosenShiftIds), [shifts, chosenShiftIds]);
  const openingFlow = !ledgerStarted;
  const formKind = openingFlow ? 'opening' : kind;
  const payoutBlocked = formKind === 'payout' && !allocationKnown;
  const copy = COPY[formKind];
  const canChooseShifts = formKind === 'payout' && claims !== undefined;
  const choosingShifts = canChooseShifts && applyTo === 'chosen';
  const parsedPayoutCents = useMemo(() => {
    if (!canChooseShifts || amount.trim() === '') {
      return undefined;
    }
    const parsed = parseCadCents(amount);
    return 'cents' in parsed && parsed.cents > 0 ? parsed.cents : undefined;
  }, [canChooseShifts, amount]);
  const autoMatch = useMemo(
    () => (claims && parsedPayoutCents !== undefined ? findAutoMatchShiftSets(claims, parsedPayoutCents) : undefined),
    [claims, parsedPayoutCents],
  );

  function clearFeedback() {
    setFieldError(undefined);
    setRequestError(undefined);
    setRecorded(undefined);
  }

  function change<K extends 'kind' | 'effectiveDate' | 'amount' | 'reason'>(field: K, value: K extends 'kind' ? EntryKind : string) {
    clearFeedback();
    setReviewingMatches(false);
    if (field === 'kind') setKind(value as EntryKind);
    if (field === 'effectiveDate') setEffectiveDate(value as string);
    if (field === 'amount') setAmount(value as string);
    if (field === 'reason') setReason(value as string);
  }

  function changeApplyTo(value: ApplyTo) {
    clearFeedback();
    setReviewingMatches(false);
    setApplyTo(value);
  }

  function applyMatchedShifts(shiftIds: readonly string[]) {
    clearFeedback();
    setReviewingMatches(false);
    setApplyTo('chosen');
    setChosenShiftIds(new Set(shiftIds));
  }

  function handleMatchShifts() {
    setReviewingMatches(true);
  }

  function toggleShift(shiftId: string) {
    clearFeedback();
    setChosenShiftIds((current) => {
      const next = new Set(current);
      if (next.has(shiftId)) {
        next.delete(shiftId);
      } else {
        next.add(shiftId);
      }
      return next;
    });
  }

  function commandForSubmit(): LedgerCommand | undefined {
    const parsed = kind === 'adjustment' ? parseSignedCad(amount) : parseRequiredCad(amount);
    if ('error' in parsed) {
      setFieldError(parsed.error);
      return undefined;
    }
    if (kind === 'adjustment' && reason.trim() === '') {
      setFieldError('An adjustment reason is required.');
      return undefined;
    }

    const signedAmountCents = kind === 'payout' ? -parsed.cents : parsed.cents;
    if (kind === 'payout' && parsed.cents === 0) {
      setFieldError('Enter a payout greater than CAD $0.00.');
      return undefined;
    }
    if (kind === 'adjustment' && signedAmountCents === 0) {
      setFieldError('Enter a non-zero signed adjustment.');
      return undefined;
    }

    const command: LedgerCommand = {
      householdId,
      effectiveDate,
      kind,
      signedAmountCents,
      reason: reason.trim(),
      idempotencyKey: createIdempotencyKey(),
    };
    if (kind !== 'payout' || !choosingShifts) {
      return command;
    }
    const shiftIds = shifts.filter((shift) => chosenShiftIds.has(shift.shiftId)).map((shift) => shift.shiftId);
    if (shiftIds.length === 0) {
      setFieldError('Choose the shifts this payout was for.');
      return undefined;
    }
    return { ...command, targets: { shiftIds } };
  }

  async function submitCommand(command: LedgerCommand): Promise<void> {
    if (pendingRef.current) return;

    const generation = currentAuthGeneration();
    const sameSession = () => currentAuthGeneration() === generation;
    pendingRef.current = true;
    rememberPendingPayout(command);
    setPending(true);
    setRequestError(undefined);

    try {
      await recordLedgerTransaction(command);
      if (!sameSession()) return;
      forgetPendingPayout(command.idempotencyKey);
      if (!mountedRef.current) return;

      setRetryCommand(undefined);
      setRecorded(command.kind);
      setAmount('');
      setReason('');
      setApplyTo('oldest');
      setChosenShiftIds(new Set());
      setReviewingMatches(false);
      onRecordedRef.current();
    } catch (error) {
      if (!sameSession()) return;
      const uncertain = errorKind(error) === 'unknown';
      if (!uncertain) forgetPendingPayout(command.idempotencyKey);
      if (!mountedRef.current) return;

      setRetryCommand(uncertain ? command : undefined);
      setRequestError(errorMessage(error));
      if (!uncertain) {
        onAuthoritativeRefreshRef.current();
      }
    } finally {
      pendingRef.current = false;
      if (mountedRef.current && sameSession()) setPending(false);
    }
  }

  function submit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (pendingRef.current) return;
    if (!retryCommand && (payoutBlocked || reviewingMatches)) return;
    const command = retryCommand ?? commandForSubmit();
    if (command) void submitCommand(command);
  }

  if (retryCommand) {
    const retryLabel = {
      opening: 'Retry opening balance',
      payout: 'Retry previous payout',
      adjustment: 'Retry previous adjustment',
    }[retryCommand.kind];
    const amountToRetry = retryCommand.kind === 'payout' ? -retryCommand.signedAmountCents : retryCommand.signedAmountCents;
    return (
      <form className="card payout-form" onSubmit={submit}>
        <h2>{COPY[retryCommand.kind].heading}</h2>
        <p>{formatMediumDate(retryCommand.effectiveDate)} · {formatMoney(amountToRetry)}</p>
        <p className="form-alert" role="alert">{requestError ?? 'The previous submission is awaiting confirmation.'}</p>
        <button className="button-primary" disabled={pending} type="submit">{pending ? 'Checking…' : retryLabel}</button>
      </form>
    );
  }

  return (
    <form className="card payout-form" noValidate onSubmit={submit}>
      <h2>{copy.heading}</h2>
      {!openingFlow ? (
        <label className="field">
          <span className="field__label">Type</span>
          <select aria-label="Type" disabled={pending} onChange={(event) => change('kind', event.target.value as EntryKind)} value={kind}>
            <option value="payout">Payout</option>
            <option value="adjustment">Adjustment</option>
          </select>
        </label>
      ) : null}
      <div className="field-pair">
        <label className="field">
          <span className="field__label">Date</span>
          <input disabled={pending} onChange={(event) => change('effectiveDate', event.target.value)} type="date" value={effectiveDate} />
        </label>
        <label className="field">
          <span className="field__label">{copy.amount}</span>
          <span className="money-input">
            <input
              aria-describedby={fieldError ? 'payout-form-error' : undefined}
              aria-invalid={Boolean(fieldError)}
              disabled={pending}
              inputMode="decimal"
              onChange={(event) => change('amount', event.target.value)}
              placeholder="0.00"
              type="text"
              value={amount}
            />
          </span>
        </label>
      </div>
      {canChooseShifts ? (
        <label className="field">
          <span className="field__label">Apply to</span>
          <select aria-label="Apply to" disabled={pending} onChange={(event) => changeApplyTo(event.target.value as ApplyTo)} value={applyTo}>
            <option value="oldest">Oldest due-back first</option>
            <option value="chosen">Chosen shifts</option>
          </select>
        </label>
      ) : null}
      {autoMatch && (autoMatch.status !== 'none' || autoMatch.searchLimited) && !reviewingMatches ? (
        <div className="chip-row">
          <button className="chip" disabled={pending} onClick={handleMatchShifts} type="button">Match shifts</button>
        </div>
      ) : null}
      {reviewingMatches ? (
        <fieldset className="form-group">
          <legend>Matching shift sets</legend>
          {autoMatch?.searchLimited ? <p role="status">Search limit reached.</p> : null}
          {autoMatch?.status === 'none' || !autoMatch ? <p role="status">No match found.</p> : null}
          <div className="chip-row">
            {autoMatch?.matches.map((candidate) => (
              <button
                className="chip"
                disabled={pending}
                key={candidate.shiftIds.join(',')}
                onClick={() => applyMatchedShifts(candidate.shiftIds)}
                type="button"
              >
                Confirm {formatMatchLabel(candidate)}
              </button>
            ))}
            <button className="quiet-button" onClick={() => setReviewingMatches(false)} type="button">Cancel matching</button>
          </div>
        </fieldset>
      ) : null}
      {choosingShifts ? (
        <fieldset className="form-group payout-targets">
          <legend>Shifts</legend>
          {shifts.length === 0 ? <p className="empty-copy">No shifts to choose.</p> : (
            <ul className="payout-targets__list">
              {shifts.map((shift) => (
                <li key={shift.shiftId}>
                  <label className="payout-targets__shift">
                    <input
                      aria-describedby={`${targetListId}-${shift.shiftId}`}
                      aria-label={`${formatMediumDate(shift.effectiveDate)} ${formatMoney(shift.dueBackCents)}`}
                      checked={chosenShiftIds.has(shift.shiftId)}
                      disabled={pending}
                      onChange={() => toggleShift(shift.shiftId)}
                      type="checkbox"
                    />
                    <span>{formatMediumDate(shift.effectiveDate)}</span>{' '}
                    <span>{formatMoney(shift.dueBackCents)} due back · <span id={`${targetListId}-${shift.shiftId}`}>{formatMoney(shift.remainingCents)} remaining</span></span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          <p className="payout-targets__total">
            <span>Selected</span>
            <span>{formatMoney(chosenTotalCents)}</span>
          </p>
        </fieldset>
      ) : null}
      {formKind === 'adjustment' ? (
        <label className="field">
          <span className="field__label">Reason</span>
          <input
            aria-describedby={fieldError ? 'payout-form-error' : undefined}
            aria-invalid={Boolean(fieldError)}
            disabled={pending}
            onChange={(event) => change('reason', event.target.value)}
            type="text"
            value={reason}
          />
        </label>
      ) : (
        <label className="field">
          <span className="field__label">Note</span>
          <input disabled={pending} onChange={(event) => change('reason', event.target.value)} type="text" value={reason} />
        </label>
      )}
      {fieldError ? <p className="field-error" id="payout-form-error" role="alert">{fieldError}</p> : null}
      {requestError ? <p className="form-alert" role="alert">{requestError}</p> : null}
      {recorded ? <p className="form-success" role="status">{COPY[recorded].recorded}</p> : null}
      <button className="button-primary" disabled={pending || payoutBlocked || reviewingMatches} type="submit">{pending ? 'Recording…' : copy.submit}</button>
    </form>
  );
}
