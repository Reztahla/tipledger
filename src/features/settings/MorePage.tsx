import { useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useHousehold } from '../../app/HouseholdProvider';
import { clearPendingShiftStorage } from '../../auth/pendingShiftStorage';
import { clearShiftEditReviews } from '../../auth/shiftEditReviewStorage';
import {
  currentAuthGeneration,
  currentAuthUserId,
  currentCrossTabAuthEpoch,
  isCrossTabSignedOutAt,
  isCurrentAuthSession,
  registerInFlight,
} from '../../auth/sessionGeneration';
import { supabase } from '../../db/client';
import { clearAllDraftRecords } from '../../offline/db';
import { Glyph } from '../../ui/Icons';
import { clearPayPeriodAnchor } from '../analytics/range';
import { TransientState } from '../../ui/RouteIllustration';
import {
  getCanonicalExportDataset,
  listAuditEvents,
  listHouseholdMembers,
  listWageRates,
} from '../../db/settings';
import { ScheduleSyncSection } from '../schedule/ScheduleSyncSection';
import { ThemeSection } from './ThemeSection';
import { versionLabel } from './appVersion';
import { AuditHistory } from './AuditHistory';
import { HouseholdMembers } from './HouseholdMembers';
import { TaxFilingPack } from './TaxFilingPack';
import { downloadCsv } from './downloadCsv';
import { exportCanonicalCsv } from './exportCsv';
import { WageRates } from './WageRates';

const REQUIRED_AUDIT_OPERATIONS = ['insert', 'update', 'soft_delete', 'restore', 'import'];

function auditOperationLabel(operation: string): string {
  switch (operation) {
    case 'insert': return 'Created';
    case 'update': return 'Updated';
    case 'soft_delete': return 'Soft-deleted';
    case 'restore': return 'Restored';
    case 'import': return 'Imported';
    default: return operation;
  }
}

export function MorePage() {
  const { householdId, userId } = useHousehold();
  const queryClient = useQueryClient();
  const [entityType, setEntityType] = useState('');
  const [operation, setOperation] = useState('');
  const [exportMessage, setExportMessage] = useState<string>();
  const [exporting, setExporting] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string>();
  const rates = useQuery({
    queryKey: ['settings', 'wage-rates', householdId],
    queryFn: () => listWageRates(householdId),
  });
  const members = useQuery({
    queryKey: ['settings', 'members', householdId],
    queryFn: () => listHouseholdMembers(householdId),
  });
  const audits = useInfiniteQuery({
    queryKey: ['settings', 'audit', householdId, entityType, operation],
    initialPageParam: undefined as undefined | { createdAt: string; id: string },
    queryFn: async ({ pageParam, signal }) => {
      // React Query cancels/ignores a stale query when the filter key changes
      // or this route unmounts. Checking both sides prevents a late response
      // from being appended to the current filter's pages.
      signal.throwIfAborted();
      const page = await listAuditEvents({
        householdId,
        entityTypes: entityType ? [entityType] : [],
        operations: operation ? [operation] : [],
        cursor: pageParam,
      });
      signal.throwIfAborted();
      return page;
    },
    getNextPageParam: (page) => (page.hasMore ? page.nextCursor ?? undefined : undefined),
  });
  const auditEvents = useMemo(
    () => audits.data?.pages.flatMap((page) => page.events) ?? [],
    [audits.data],
  );
  const auditOperations = useMemo(() => [...new Set([
    ...REQUIRED_AUDIT_OPERATIONS,
    ...auditEvents.map((event) => event.operation),
  ])].sort(), [auditEvents]);

  async function refreshRates(): Promise<void> {
    await queryClient.invalidateQueries({ queryKey: ['settings', 'wage-rates', householdId] });
    await queryClient.invalidateQueries({ queryKey: ['settings', 'audit', householdId] });
  }

  const exportControllers = useRef(new Set<AbortController>());
  useEffect(() => {
    const controllers = exportControllers.current;
    return () => {
      for (const controller of controllers) {
        controller.abort();
      }
      controllers.clear();
    };
  }, []);

  async function exportCsv(): Promise<void> {
    // The export belongs to the session that asked for it: it is dropped if
    // this page unmounts or the auth session changes before the data arrives.
    const controller = new AbortController();
    const { signal } = controller;
    const startGeneration = currentAuthGeneration();
    const initiatorUserId = userId;
    exportControllers.current.add(controller);
    const release = registerInFlight(controller);
    setExporting(true);
    setExportMessage(undefined);
    try {
      const dataset = await getCanonicalExportDataset(householdId);
      if (signal.aborted || !isCurrentAuthSession(startGeneration, initiatorUserId)) {
        return;
      }
      if (downloadCsv(exportCanonicalCsv(dataset), 'tip-ledger-export.csv', { signal })) {
        setExportMessage('CSV downloaded to this device.');
      }
    } catch {
      if (!signal.aborted) {
        setExportMessage('Unable to prepare the export. Please refresh and try again.');
      }
    } finally {
      release();
      exportControllers.current.delete(controller);
      if (!signal.aborted) {
        setExporting(false);
      }
    }
  }

  async function handleSignOut(): Promise<void> {
    const startGeneration = currentAuthGeneration();
    setSigningOut(true);
    setSignOutError(undefined);
    try {
      const { error } = await supabase.auth.signOut();
      if (error) {
        setSignOutError('Unable to sign out. Please try again.');
        return;
      }
      queryClient.clear();
      clearPayPeriodAnchor();
      if (currentAuthGeneration() === startGeneration) {
        clearPendingShiftStorage();
        clearShiftEditReviews();
      }
      // AuthGate runs the same erasure on SIGNED_OUT and holds the sign-in
      // screen for it; this one stops if a newer session has started in this
      // tab OR another tab on the same origin.
      const signedOutGeneration = currentAuthGeneration();
      const signedOutEpoch = currentCrossTabAuthEpoch();
      await clearAllDraftRecords({
        shouldProceed: () => (
          currentAuthGeneration() === signedOutGeneration
          && currentAuthUserId() === null
          && isCrossTabSignedOutAt(signedOutEpoch)
        ),
      });
    } catch {
      setSignOutError('Unable to sign out. Please try again.');
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <main className="more-page">
      <header className="page-header">
        <h1>More</h1>
      </header>
      <details className="settings-group settings-group--taxes" open>
        <summary><h2>Taxes &amp; exports</h2></summary>
        <TaxFilingPack householdId={householdId} />
        <section aria-labelledby="export-heading" className="settings-section export-csv">
          <h2 id="export-heading">Export CSV</h2>
          <button className="button-secondary" disabled={exporting} onClick={() => void exportCsv()} type="button">
            <Glyph name="download" size={18} />
            {exporting ? 'Preparing CSV…' : 'Download CSV'}
          </button>
          {exportMessage ? <p role={exportMessage.startsWith('CSV') ? 'status' : 'alert'}>{exportMessage}</p> : null}
        </section>
      </details>
      <details className="settings-group" open>
        <summary><h2>Schedule &amp; rates</h2></summary>
        <ScheduleSyncSection householdId={householdId} />
      {rates.isPending ? (
        <TransientState kind="loading">
          <p role="status">Loading wage rates…</p>
        </TransientState>
      ) : null}
      {rates.isError ? (
        <TransientState kind="error">
          <p role="alert">Unable to load wage rates. Please refresh.</p>
        </TransientState>
      ) : null}
      {rates.data ? <WageRates householdId={householdId} onCreated={refreshRates} rates={rates.data} /> : null}
      </details>
      <details className="settings-group" open>
        <summary><h2>Appearance</h2></summary>
        <ThemeSection />
      </details>
      <details className="settings-group" open>
        <summary><h2>Audit &amp; household</h2></summary>
      {members.isPending ? (
        <TransientState kind="loading">
          <p role="status">Loading household members…</p>
        </TransientState>
      ) : null}
      {members.isError ? (
        <TransientState kind="error">
          <p role="alert">Unable to load household members. Please refresh.</p>
        </TransientState>
      ) : null}
      {members.data ? <HouseholdMembers members={members.data} /> : null}
      <section aria-labelledby="audit-filter-heading" className="settings-section audit-filters">
        <h2 id="audit-filter-heading" className="sr-only">Audit filters</h2>
        <label className="field">
          <span className="field__label">Audit entity type</span>
          <select aria-label="Audit entity type" onChange={(event) => setEntityType(event.target.value)} value={entityType}>
            <option value="">All entities</option>
            <option value="shift">Shifts</option>
            <option value="ledger_transaction">Ledger transactions</option>
            <option value="wage_rate">Wage rates</option>
          </select>
        </label>
        <label className="field">
          <span className="field__label">Audit operation</span>
          <select aria-label="Audit operation" onChange={(event) => setOperation(event.target.value)} value={operation}>
            <option value="">All operations</option>
            {auditOperations.map((auditOperation) => (
              <option key={auditOperation} value={auditOperation}>{auditOperationLabel(auditOperation)}</option>
            ))}
          </select>
        </label>
      </section>
      {audits.isPending ? (
        <TransientState kind="loading">
          <p role="status">Loading audit history…</p>
        </TransientState>
      ) : null}
      {audits.isError ? (
        <TransientState kind="error">
          <p role="alert">Unable to load audit history. Please refresh.</p>
        </TransientState>
      ) : null}
      {audits.data ? (
        <AuditHistory
          events={auditEvents}
          hasMore={audits.hasNextPage}
          isLoadingOlder={audits.isFetchingNextPage}
          onLoadOlder={() => void audits.fetchNextPage()}
        />
      ) : null}
      </details>
      <details className="settings-group" open>
        <summary><h2 id="account-heading">Account</h2></summary>
      <section aria-labelledby="account-heading" className="settings-section account-section">
        <button className="button-secondary" disabled={signingOut} onClick={() => void handleSignOut()} type="button">
          {signingOut ? 'Signing out…' : 'Sign out'}
        </button>
        {signOutError ? <p role="alert">{signOutError}</p> : null}
      </section>
      <footer className="app-version">
        <p>{versionLabel()}</p>
      </footer>
      </details>
    </main>
  );
}
