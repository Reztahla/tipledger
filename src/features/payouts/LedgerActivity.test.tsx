import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const household = vi.hoisted(() => ({ useHousehold: vi.fn() }));
const payouts = vi.hoisted(() => ({
  getPayoutAllocations: vi.fn(),
  getPayoutLedger: vi.fn(),
  recordLedgerTransaction: vi.fn(),
  voidLedgerTransaction: vi.fn(),
}));

vi.mock('../../app/HouseholdProvider', () => household);
vi.mock('../../db/payouts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/payouts')>();
  return {
    ...actual,
    getPayoutAllocations: payouts.getPayoutAllocations,
    getPayoutLedger: payouts.getPayoutLedger,
    recordLedgerTransaction: payouts.recordLedgerTransaction,
    voidLedgerTransaction: payouts.voidLedgerTransaction,
  };
});

import { PayoutRepositoryError, type LedgerActivity as LedgerActivityItem, type PayoutLedgerSnapshot } from '../../db/payouts';
import { LedgerActivity } from './LedgerActivity';
import { PayoutsPage } from './PayoutsPage';

const householdId = '00000000-0000-0000-0000-000000000100';
const actorId = '00000000-0000-0000-0000-000000000001';
const openingId = '00000000-0000-0000-0000-000000000201';
const accrualId = '00000000-0000-0000-0000-000000000202';
const payoutId = '00000000-0000-0000-0000-000000000203';
const adjustmentId = '00000000-0000-0000-0000-000000000204';

const transactions: LedgerActivityItem[] = [
  {
    id: openingId,
    householdId,
    effectiveDate: '2026-08-01',
    kind: 'opening',
    signedAmountCents: 5_000,
    reason: 'Opening balance',
    createdBy: actorId,
    createdAt: '2026-08-01T12:00:00.000Z',
    runningBalanceCents: 5_000,
    allocations: [],
  },
  {
    id: accrualId,
    householdId,
    effectiveDate: '2026-08-02',
    kind: 'accrual',
    signedAmountCents: 10_000,
    reason: 'Due-back tips',
    createdBy: actorId,
    createdAt: '2026-08-02T20:00:00.000Z',
    runningBalanceCents: 15_000,
    allocations: [],
  },
  {
    id: payoutId,
    householdId,
    effectiveDate: '2026-08-06',
    kind: 'payout',
    signedAmountCents: -3_000,
    reason: 'Friday payout',
    createdBy: actorId,
    createdAt: '2026-08-06T20:00:00.000Z',
    runningBalanceCents: 12_000,
    allocations: [],
  },
  {
    id: adjustmentId,
    householdId,
    effectiveDate: '2026-08-07',
    kind: 'adjustment',
    signedAmountCents: 500,
    reason: 'Tip-out correction',
    createdBy: actorId,
    createdAt: '2026-08-07T20:00:00.000Z',
    runningBalanceCents: 12_500,
    allocations: [],
  },
];

function rowByTitle(title: string): HTMLElement {
  const heading = screen.getByText(title, { selector: '.ledger-row__title' });
  const row = heading.closest('li.ledger-row');
  if (!row) {
    throw new Error(`Missing ledger row for ${title}`);
  }
  return row as HTMLElement;
}

describe('LedgerActivity void flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    household.useHousehold.mockReturnValue({ householdId, role: 'editor', userId: actorId });
    payouts.voidLedgerTransaction.mockResolvedValue({
      transaction: {
        id: payoutId,
        householdId,
        effectiveDate: '2026-08-06',
        kind: 'payout',
        signedAmountCents: -3_000,
        reason: 'Friday payout',
        createdBy: actorId,
        createdAt: '2026-08-06T20:00:00.000Z',
      },
      balanceCents: 15_500,
    });
  });

  it.each(['editor', 'owner'] as const)(
    'shows Void only on payout and adjustment rows for %s role, never opening or accrual',
    (role) => {
      render(
        <LedgerActivity
          householdId={householdId}
          onVoided={vi.fn()}
          role={role}
          transactions={transactions}
        />,
      );

      expect(within(rowByTitle('Payout received')).getByRole('button', { name: 'Void' })).toBeVisible();
      expect(within(rowByTitle('Adjustment')).getByRole('button', { name: 'Void' })).toBeVisible();
      expect(within(rowByTitle('Opening balance')).queryByRole('button', { name: 'Void' })).toBeNull();
      expect(within(rowByTitle('Due-back accrued')).queryByRole('button', { name: 'Void' })).toBeNull();
    },
  );

  it.each([undefined, 'viewer', 'member'])('hides Void on all rows when role is %s', (role) => {
    render(
      <LedgerActivity
        householdId={householdId}
        onVoided={vi.fn()}
        role={role}
        transactions={transactions}
      />,
    );

    expect(screen.queryByRole('button', { name: 'Void' })).toBeNull();
  });

  it('opens compact inline confirmation and dismisses it on Cancel without calling the RPC', async () => {
    const user = userEvent.setup();
    render(
      <LedgerActivity
        householdId={householdId}
        onVoided={vi.fn()}
        role="editor"
        transactions={transactions}
      />,
    );

    const payoutRow = rowByTitle('Payout received');
    await user.click(within(payoutRow).getByRole('button', { name: 'Void' }));

    expect(within(payoutRow).getByLabelText('Void reason')).toBeVisible();
    expect(within(payoutRow).getByRole('button', { name: 'Confirm void' })).toBeVisible();
    expect(within(payoutRow).getByRole('button', { name: 'Cancel' })).toBeVisible();

    await user.click(within(payoutRow).getByRole('button', { name: 'Cancel' }));

    expect(within(payoutRow).queryByLabelText('Void reason')).toBeNull();
    expect(within(payoutRow).getByRole('button', { name: 'Void' })).toBeVisible();
    expect(payouts.voidLedgerTransaction).not.toHaveBeenCalled();
  });

  it('validates that void reason is non-empty and at most 500 trimmed characters before calling Supabase', async () => {
    const user = userEvent.setup();
    render(
      <LedgerActivity
        householdId={householdId}
        onVoided={vi.fn()}
        role="editor"
        transactions={transactions}
      />,
    );

    const payoutRow = rowByTitle('Payout received');
    await user.click(within(payoutRow).getByRole('button', { name: 'Void' }));

    await user.type(within(payoutRow).getByLabelText('Void reason'), '   ');
    await user.click(within(payoutRow).getByRole('button', { name: 'Confirm void' }));

    expect(within(payoutRow).getByRole('alert')).toHaveTextContent('A void reason is required.');
    expect(payouts.voidLedgerTransaction).not.toHaveBeenCalled();

    const input = within(payoutRow).getByLabelText('Void reason');
    await user.clear(input);
    await user.click(input);
    await user.paste('x'.repeat(501));
    await user.click(within(payoutRow).getByRole('button', { name: 'Confirm void' }));

    expect(within(payoutRow).getByRole('alert')).toHaveTextContent('Void reason must be at most 500 characters.');
    expect(payouts.voidLedgerTransaction).not.toHaveBeenCalled();
  });

  it('submits trimmed reason with a crypto.randomUUID idempotency key and calls onVoided', async () => {
    const user = userEvent.setup();
    const onVoided = vi.fn();
    const uuidSpy = vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000901');

    try {
      render(
        <LedgerActivity
          householdId={householdId}
          onVoided={onVoided}
          role="owner"
          transactions={transactions}
        />,
      );

      const adjustmentRow = rowByTitle('Adjustment');
      await user.click(within(adjustmentRow).getByRole('button', { name: 'Void' }));
      await user.type(within(adjustmentRow).getByLabelText('Void reason'), '  Entered twice  ');
      await user.click(within(adjustmentRow).getByRole('button', { name: 'Confirm void' }));

      await waitFor(() => {
        expect(payouts.voidLedgerTransaction).toHaveBeenCalledWith({
          householdId,
          transactionId: adjustmentId,
          reason: 'Entered twice',
          idempotencyKey: '00000000-0000-4000-8000-000000000901',
        });
      });
      expect(onVoided).toHaveBeenCalledTimes(1);
      expect(within(adjustmentRow).queryByLabelText('Void reason')).toBeNull();
    } finally {
      uuidSpy.mockRestore();
    }
  });

  it('reuses the same idempotency key when retrying after an unknown error, and rotates after a rejected error', async () => {
    const user = userEvent.setup();
    const onVoided = vi.fn();
    const uuidSpy = vi.spyOn(globalThis.crypto, 'randomUUID')
      .mockReturnValueOnce('00000000-0000-4000-8000-000000000911')
      .mockReturnValueOnce('00000000-0000-4000-8000-000000000912');

    payouts.voidLedgerTransaction
      .mockRejectedValueOnce(new PayoutRepositoryError('unknown', 'Unable to confirm that this entry was voided. Please retry.'))
      .mockRejectedValueOnce(new PayoutRepositoryError('rejected', 'Unable to void this entry. Review the details and try again.'))
      .mockResolvedValueOnce({
        transaction: {
          id: payoutId,
          householdId,
          effectiveDate: '2026-08-06',
          kind: 'payout',
          signedAmountCents: -3_000,
          reason: 'Friday payout',
          createdBy: actorId,
          createdAt: '2026-08-06T20:00:00.000Z',
        },
        balanceCents: 15_500,
      });

    try {
      render(
        <LedgerActivity
          householdId={householdId}
          onVoided={onVoided}
          role="editor"
          transactions={transactions}
        />,
      );

      const payoutRow = rowByTitle('Payout received');
      await user.click(within(payoutRow).getByRole('button', { name: 'Void' }));
      await user.type(within(payoutRow).getByLabelText('Void reason'), 'Duplicate transfer');

      await user.click(within(payoutRow).getByRole('button', { name: 'Confirm void' }));
      expect(await within(payoutRow).findByRole('alert')).toHaveTextContent(
        'Unable to confirm that this entry was voided. Please retry.',
      );
      expect(payouts.voidLedgerTransaction).toHaveBeenNthCalledWith(1, expect.objectContaining({
        idempotencyKey: '00000000-0000-4000-8000-000000000911',
      }));

      // Retry after unknown error reuses the exact same idempotency key.
      await user.click(within(payoutRow).getByRole('button', { name: 'Confirm void' }));
      expect(await within(payoutRow).findByRole('alert')).toHaveTextContent(
        'Unable to void this entry. Review the details and try again.',
      );
      expect(payouts.voidLedgerTransaction).toHaveBeenNthCalledWith(2, expect.objectContaining({
        idempotencyKey: '00000000-0000-4000-8000-000000000911',
      }));

      // Retry after definitive rejected error generates a new idempotency key.
      await user.click(within(payoutRow).getByRole('button', { name: 'Confirm void' }));
      await waitFor(() => {
        expect(onVoided).toHaveBeenCalledTimes(1);
      });
      expect(payouts.voidLedgerTransaction).toHaveBeenNthCalledWith(3, expect.objectContaining({
        idempotencyKey: '00000000-0000-4000-8000-000000000912',
      }));
    } finally {
      uuidSpy.mockRestore();
    }
  });

  it('invalidates the authoritative ["payouts", householdId] queries from PayoutsPage after voiding', async () => {
    const user = userEvent.setup();
    const initialSnapshot: PayoutLedgerSnapshot = {
      ledgerStarted: true,
      ledgerStartedOn: '2026-08-01',
      accruedDueBackCents: 10_000,
      balanceCents: 12_500,
      transactions,
      historicalEvidence: [],
    };
    const refreshedSnapshot: PayoutLedgerSnapshot = {
      ledgerStarted: true,
      ledgerStartedOn: '2026-08-01',
      accruedDueBackCents: 10_000,
      balanceCents: 15_500,
      transactions: transactions.filter((item) => item.id !== payoutId),
      historicalEvidence: [],
    };
    payouts.getPayoutLedger
      .mockResolvedValueOnce(initialSnapshot)
      .mockResolvedValueOnce(refreshedSnapshot);
    payouts.getPayoutAllocations.mockResolvedValue({
      ruleAdopted: true,
      unappliedCreditCents: 0,
      payouts: [],
      claims: [],
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <PayoutsPage />
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('heading', { name: 'Payouts' })).toBeVisible();
    expect(within(screen.getByTestId('balance-card')).getByText('$125.00')).toBeVisible();

    const payoutRow = rowByTitle('Payout received');
    await user.click(within(payoutRow).getByRole('button', { name: 'Void' }));
    await user.type(within(payoutRow).getByLabelText('Void reason'), 'Wrong amount');
    await user.click(within(payoutRow).getByRole('button', { name: 'Confirm void' }));

    await waitFor(() => {
      expect(payouts.getPayoutLedger).toHaveBeenCalledTimes(2);
      expect(payouts.getPayoutAllocations).toHaveBeenCalledTimes(2);
    });
    expect(within(screen.getByTestId('balance-card')).getByText('$155.00')).toBeVisible();
    expect(screen.queryByText('Payout received', { selector: '.ledger-row__title' })).toBeNull();
  });
});
