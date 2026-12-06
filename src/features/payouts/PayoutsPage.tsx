import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useHousehold } from '../../app/HouseholdProvider';
import { formatMoney } from '../../ui/format';
import { TransientState } from '../../ui/RouteIllustration';
import { getPayoutAllocations, getPayoutLedger, type HistoricalReconciliationEvidence } from '../../db/payouts';
import { BalanceCard } from './BalanceCard';
import { LedgerActivity } from './LedgerActivity';
import { Paydays } from './Paydays';
import { PayoutForm } from './PayoutForm';

function HistoricalEvidence({ evidence }: { evidence: HistoricalReconciliationEvidence[] }) {
  if (evidence.length === 0) {
    return null;
  }
  return (
    <section aria-labelledby="legacy-reconciliation-heading" className="card legacy-reconciliation">
      <div className="card__header">
        <h2 id="legacy-reconciliation-heading">Legacy historical reconciliation</h2>
      </div>
      <ul className="evidence-list">
        {evidence.map((item) => (
          <li key={`${item.sourceFile}:${item.line}:${item.text}`}>
            {formatMoney(item.recordedCents)} — {item.sourceFile}:{item.line} — {item.text}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function PayoutsPage() {
  const { householdId, role } = useHousehold();
  const queryClient = useQueryClient();
  const ledger = useQuery({
    queryKey: ['payouts', householdId],
    queryFn: () => getPayoutLedger(householdId),
  });
  // Shares the ledger's key prefix, so every ledger refresh also checks mode.
  const allocations = useQuery({
    queryKey: ['payouts', householdId, 'allocations'],
    queryFn: () => getPayoutAllocations(householdId),
  });
  const allocationMode = allocations.isError ? 'failed'
    : allocations.data === undefined || (!allocations.data.ruleAdopted && allocations.fetchStatus !== 'idle') ? 'loading'
      : allocations.data.ruleAdopted ? 'adopted' : 'legacy';
  const onRule = allocationMode === 'adopted' ? allocations.data : undefined;

  function refreshAuthoritativeLedger(): void {
    void queryClient.invalidateQueries({ queryKey: ['payouts', householdId] });
  }

  function recordAuthoritativeLedgerResult(): void {
    refreshAuthoritativeLedger();
  }

  if (ledger.isPending) {
    return (
      <main className="payouts-page">
        <TransientState kind="loading">
          <p role="status">Loading payout ledger…</p>
        </TransientState>
      </main>
    );
  }
  if (ledger.isError || !ledger.data) {
    return (
      <main className="payouts-page">
        <TransientState kind="error">
          <p role="alert">Unable to load the payout ledger. Please refresh.</p>
        </TransientState>
      </main>
    );
  }

  return (
    <main className="payouts-page">
      <header className="page-header">
        <h1>Payouts</h1>
      </header>
      <BalanceCard balanceCents={ledger.data.balanceCents} unappliedCreditCents={onRule?.unappliedCreditCents} />
      {ledger.data.ledgerStarted && allocationMode === 'loading' ? (
        <p role="status">{allocations.fetchStatus === 'paused' ? 'Allocation mode will load when online.' : 'Loading allocation mode…'}</p>
      ) : null}
      {ledger.data.ledgerStarted && allocationMode === 'failed' ? (
        <div>
          <p role="alert">Unable to load allocation mode.</p>
          <button className="quiet-button" disabled={allocations.isFetching} onClick={() => void allocations.refetch()} type="button">
            Retry allocation mode
          </button>
        </div>
      ) : null}
      <PayoutForm
        key={ledger.data.ledgerStarted ? 'started' : 'not-started'}
        allocationKnown={allocationMode === 'adopted' || allocationMode === 'legacy'}
        claims={onRule?.claims}
        householdId={householdId}
        ledgerStarted={ledger.data.ledgerStarted}
        onAuthoritativeRefresh={refreshAuthoritativeLedger}
        onRecorded={recordAuthoritativeLedgerResult}
      />
      <Paydays onRule={onRule !== undefined} transactions={ledger.data.transactions} />
      <LedgerActivity
        householdId={householdId}
        onVoided={refreshAuthoritativeLedger}
        role={role}
        transactions={ledger.data.transactions}
      />
      <HistoricalEvidence evidence={ledger.data.historicalEvidence} />
    </main>
  );
}
