import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import {
  PayoutRepositoryError,
  voidLedgerTransaction,
  type LedgerActivity as LedgerActivityItem,
} from '../../db/payouts';
import { formatMediumDate, formatMoney, formatSignedMoney } from '../../ui/format';
import { Glyph, type GlyphName } from '../../ui/Icons';

type LedgerActivityProps = {
  transactions: LedgerActivityItem[];
  householdId?: string;
  role?: string;
  onVoided?: () => void | Promise<void>;
};

type PendingVoidAttempt = {
  fingerprint: string;
  key: string;
};

const MAX_VOID_REASON_LENGTH = 500;

function createIdempotencyKey(): string {
  return globalThis.crypto.randomUUID();
}

function titleFor(kind: LedgerActivityItem['kind']): string {
  switch (kind) {
    case 'opening': return 'Opening balance';
    case 'accrual': return 'Due-back accrued';
    case 'payout': return 'Payout received';
    case 'adjustment': return 'Adjustment';
  }
}

function glyphFor(kind: LedgerActivityItem['kind']): GlyphName {
  switch (kind) {
    case 'opening': return 'flag';
    case 'accrual': return 'plus';
    case 'payout': return 'arrow-in';
    case 'adjustment': return 'adjust';
  }
}

function canVoidTransaction(kind: LedgerActivityItem['kind']): boolean {
  return kind === 'payout' || kind === 'adjustment';
}

function canVoidForRole(role: string | undefined): boolean {
  return role === 'owner' || role === 'editor';
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : 'Unable to confirm that this entry was voided. Please retry.';
}

export function LedgerActivity({ transactions, householdId, role, onVoided }: LedgerActivityProps) {
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const attemptRef = useRef<PendingVoidAttempt | undefined>(undefined);
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  const onVoidedRef = useRef(onVoided);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    onVoidedRef.current = onVoided;
  }, [onVoided]);

  // The ledger is stored oldest-first so each running balance builds on the
  // one before it; the newest movement is shown first.
  const newestFirst = [...transactions].reverse();
  const openingIds = new Set(transactions.filter((transaction) => transaction.kind === 'opening').map((transaction) => transaction.id));
  const voidEnabled = Boolean(householdId) && canVoidForRole(role);

  function openConfirm(transactionId: string) {
    if (pendingRef.current) {
      return;
    }
    attemptRef.current = undefined;
    setConfirmingId(transactionId);
    setReason('');
    setError(undefined);
  }

  function closeConfirm() {
    if (pendingRef.current) {
      return;
    }
    attemptRef.current = undefined;
    setConfirmingId(null);
    setReason('');
    setError(undefined);
  }

  async function submitVoid(event: FormEvent<HTMLFormElement>, transactionId: string) {
    event.preventDefault();
    if (!householdId || pendingRef.current) {
      return;
    }
    const trimmedReason = reason.trim();
    if (trimmedReason.length === 0) {
      setError('A void reason is required.');
      return;
    }
    if (trimmedReason.length > MAX_VOID_REASON_LENGTH) {
      setError('Void reason must be at most 500 characters.');
      return;
    }

    const fingerprint = JSON.stringify({ householdId, transactionId, reason: trimmedReason });
    const idempotencyKey = attemptRef.current?.fingerprint === fingerprint
      ? attemptRef.current.key
      : createIdempotencyKey();
    attemptRef.current = { fingerprint, key: idempotencyKey };
    pendingRef.current = true;
    setPending(true);
    setError(undefined);

    try {
      await voidLedgerTransaction({
        householdId,
        transactionId,
        reason: trimmedReason,
        idempotencyKey,
      });
      attemptRef.current = undefined;
      if (!mountedRef.current) {
        return;
      }
      setConfirmingId(null);
      setReason('');
      await onVoidedRef.current?.();
    } catch (caught) {
      if (caught instanceof PayoutRepositoryError && caught.kind !== 'unknown') {
        attemptRef.current = undefined;
      }
      if (!mountedRef.current) {
        return;
      }
      setError(errorMessage(caught));
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) {
        setPending(false);
      }
    }
  }

  return (
    <section aria-label="Ledger activity" className="card ledger-activity">
      <div className="card__header ledger-activity__header">
        <h2>Ledger activity</h2>
      </div>
      {transactions.length === 0 ? <p className="empty-copy">No live ledger activity yet.</p> : (
        <ol className="ledger-list">
          {newestFirst.map((transaction) => {
            const tone = transaction.signedAmountCents < 0 ? 'paid' : 'owed';
            const showVoid = voidEnabled && canVoidTransaction(transaction.kind);
            const isConfirming = showVoid && confirmingId === transaction.id;
            return (
              <li className={`ledger-row ledger-row--${transaction.kind} ledger-row--${tone}`} key={transaction.id}>
                <span aria-hidden="true" className="ledger-row__icon">
                  <Glyph name={glyphFor(transaction.kind)} size={16} />
                </span>
                <div className="ledger-row__content">
                  <div className="ledger-row__line">
                    <strong className="ledger-row__title">{titleFor(transaction.kind)}</strong>
                    <strong className="ledger-row__amount">{formatSignedMoney(transaction.signedAmountCents)}</strong>
                  </div>
                  <div className="ledger-row__line ledger-row__line--meta">
                    <span>{formatMediumDate(transaction.effectiveDate)}</span>
                    <span>Balance {formatMoney(transaction.runningBalanceCents)}</span>
                  </div>
                  {/* An accrual's reason is always the same system text, so only entered reasons show. */}
                  {transaction.reason && transaction.kind !== 'accrual' ? <p className="ledger-row__reason">{transaction.reason}</p> : null}
                  {transaction.allocations.length > 0 ? (
                    <ul aria-label={`Payout allocations for ${transaction.effectiveDate}`} className="ledger-row__allocations">
                      {transaction.allocations.map((allocation) => (
                        <li key={allocation.id}>
                          {openingIds.has(allocation.accrualTransactionId)
                            ? `${formatMoney(allocation.amountCents)} applied to the opening balance`
                            : `${formatMoney(allocation.amountCents)} applied to due-back from ${formatMediumDate(allocation.accrualEffectiveDate)}`}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {showVoid && !isConfirming ? (
                    <div className="action-row">
                      <button
                        className="button-danger"
                        disabled={pending}
                        onClick={() => openConfirm(transaction.id)}
                        type="button"
                      >
                        Void
                      </button>
                    </div>
                  ) : null}
                  {isConfirming ? (
                    <form
                      aria-label={`Void ${titleFor(transaction.kind).toLowerCase()}`}
                      className="revision-form"
                      noValidate
                      onSubmit={(event) => void submitVoid(event, transaction.id)}
                    >
                      <label className="field">
                        <span className="field__label">Void reason</span>
                        <input
                          disabled={pending}
                          onChange={(event) => {
                            attemptRef.current = undefined;
                            setError(undefined);
                            setReason(event.target.value);
                          }}
                          required
                          type="text"
                          value={reason}
                        />
                      </label>
                      {error ? <p className="form-alert" role="alert">{error}</p> : null}
                      <div className="action-row">
                        <button
                          className="button-danger button-danger--solid"
                          disabled={pending}
                          type="submit"
                        >
                          {pending ? 'Voiding…' : 'Confirm void'}
                        </button>
                        <button
                          className="button-secondary"
                          disabled={pending}
                          onClick={closeConfirm}
                          type="button"
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
