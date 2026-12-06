import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const household = vi.hoisted(() => ({ useHousehold: vi.fn() }));
const payouts = vi.hoisted(() => ({
  getPayoutAllocations: vi.fn(),
  getPayoutLedger: vi.fn(),
  recordLedgerTransaction: vi.fn(),
}));

vi.mock('../../app/HouseholdProvider', () => household);
vi.mock('../../db/payouts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../db/payouts')>(),
  ...payouts,
}));

import { PayoutsPage } from './PayoutsPage';
import { AppRoutes } from '../../app/routes';
import { recordAuthSession } from '../../auth/sessionGeneration';
import { edmontonToday } from '../../domain/edmontonTime';
import { shiftPlainDate } from '../../domain/weekDueBack';
import type { LedgerCommand, LedgerResult } from '../../domain/types';
import type { PayoutAllocations, PayoutLedgerSnapshot } from '../../db/payouts';

const householdId = '00000000-0000-0000-0000-000000000100';

const payoutResult: LedgerResult = {
  transaction: {
    id: '00000000-0000-0000-0000-000000000205',
    householdId,
    effectiveDate: '2026-08-06',
    kind: 'payout',
    signedAmountCents: -3_000,
    reason: 'Friday payout',
    createdBy: '00000000-0000-0000-0000-000000000001',
    createdAt: '2026-08-06T20:00:00.000Z',
  },
  balanceCents: 7_000,
  allocationIds: ['00000000-0000-0000-0000-000000000301'],
};

function snapshot(overrides: Partial<PayoutLedgerSnapshot> = {}): PayoutLedgerSnapshot {
  return {
    ledgerStarted: true,
    ledgerStartedOn: '2026-08-01',
    accruedDueBackCents: 10_000,
    balanceCents: 7_000,
    transactions: [
      {
        id: '00000000-0000-0000-0000-000000000401',
        householdId,
        effectiveDate: '2026-08-01',
        kind: 'accrual',
        signedAmountCents: 10_000,
        reason: 'Due-back tips',
        createdBy: '00000000-0000-0000-0000-000000000001',
        createdAt: '2026-08-01T20:00:00.000Z',
        runningBalanceCents: 10_000,
        allocations: [],
      },
      {
        ...payoutResult.transaction,
        runningBalanceCents: 7_000,
        allocations: [{
          id: '00000000-0000-0000-0000-000000000301',
          amountCents: 3_000,
          accrualTransactionId: '00000000-0000-0000-0000-000000000401',
          accrualEffectiveDate: '2026-08-01',
        }],
      },
    ],
    historicalEvidence: [],
    ...overrides,
  };
}

const shiftA = '00000000-0000-0000-0000-000000000501';
const shiftB = '00000000-0000-0000-0000-000000000502';
const shiftC = '00000000-0000-0000-0000-000000000503';

function allocations(overrides: Partial<PayoutAllocations> = {}): PayoutAllocations {
  return {
    ruleAdopted: true,
    unappliedCreditCents: 0,
    payouts: [],
    claims: [
      { transactionId: '00000000-0000-0000-0000-000000000601', kind: 'accrual', shiftId: shiftA, effectiveDate: '2026-08-01', amountCents: 2_245, paidCents: 2_245 },
      { transactionId: '00000000-0000-0000-0000-000000000602', kind: 'accrual', shiftId: shiftB, effectiveDate: '2026-08-02', amountCents: 1_985, paidCents: 385 },
      { transactionId: '00000000-0000-0000-0000-000000000603', kind: 'accrual', shiftId: shiftC, effectiveDate: '2026-08-03', amountCents: 2_615, paidCents: 0 },
    ],
    ...overrides,
  };
}

function renderPayouts() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <PayoutsPage />
    </QueryClientProvider>,
  );
}

describe('PayoutsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    household.useHousehold.mockReturnValue({ householdId, role: 'editor' });
    payouts.getPayoutLedger.mockResolvedValue(snapshot());
    payouts.getPayoutAllocations.mockResolvedValue(allocations());
    payouts.recordLedgerTransaction.mockResolvedValue(payoutResult);
  });

  it('shows an owed balance, a partial payout, and its allocation detail', async () => {
    renderPayouts();

    expect(await screen.findByRole('heading', { name: 'Payouts' })).toBeVisible();
    expect(within(screen.getByTestId('balance-card')).getByText('Total owed')).toBeVisible();
    expect(within(screen.getByTestId('balance-card')).getByText('$70.00')).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Record payout' })).toBeVisible();
    const activity = screen.getByRole('region', { name: 'Ledger activity' });
    expect(within(activity).getByText('Payout received')).toBeVisible();
    expect(within(activity).getByText('Balance $70.00')).toBeVisible();
    expect(within(activity).getByText('$30.00 applied to due-back from Aug 1, 2026')).toBeVisible();

    // Stored oldest-first for the running balance, shown newest-first with signed amounts.
    const movements = within(activity).getAllByRole('listitem').filter((item) => item.classList.contains('ledger-row'));
    expect(movements.map((item) => item.querySelector('.ledger-row__title')?.textContent)).toEqual([
      'Payout received',
      'Due-back accrued',
    ]);
    expect(within(movements[0]).getByText('-$30.00')).toBeVisible();
    expect(within(movements[1]).getByText('+$100.00')).toBeVisible();
    expect(within(movements[1]).getByText('Balance $100.00')).toBeVisible();
    // An accrual's reason is fixed system text, so its row leaves it out; an entered note shows.
    expect(within(movements[1]).queryByText('Due-back tips')).toBeNull();
    expect(within(movements[0]).getByText('Friday payout')).toBeVisible();
  });

  it('shows the Monday–Sunday week each payout settled, with the amount it settled', async () => {
    renderPayouts();

    const paydays = await screen.findByRole('region', { name: 'Paydays' });
    const weeks = within(paydays).getByRole('list', { name: 'Weeks settled by the Aug 6, 2026 payout' });
    // August 1, 2026 is a Saturday, in the week of Monday, July 27.
    expect(within(weeks).getByText('Week of Jul 27 – Aug 2, 2026')).toBeVisible();
    expect(within(weeks).getByText('$30.00')).toBeVisible();
    expect(within(weeks).getAllByRole('listitem')).toHaveLength(1);
    expect(within(paydays).queryByText(/Part of|still unpaid|credit|Opening balance/i)).toBeNull();
  });

  it('shows the credit a payout has beyond what is owed as unapplied', async () => {
    const base = snapshot();
    const [accrualRow, payoutRow] = base.transactions;
    const allocation = payoutRow.allocations[0];
    // $60 accrues and a $100 payout settles it. A $30 shift logged later
    // takes $30 of the $40 left over, so $10 stays unapplied: a $10 credit.
    payouts.getPayoutLedger.mockResolvedValue(snapshot({
      balanceCents: -1_000,
      transactions: [
        { ...accrualRow, id: '00000000-0000-0000-0000-000000000411', effectiveDate: '2026-08-04', signedAmountCents: 6_000, runningBalanceCents: 6_000 },
        {
          ...payoutRow,
          id: '00000000-0000-0000-0000-000000000412',
          effectiveDate: '2026-08-08',
          signedAmountCents: -10_000,
          runningBalanceCents: -4_000,
          allocations: [
            { ...allocation, id: '00000000-0000-0000-0000-000000000311', amountCents: 6_000, accrualTransactionId: '00000000-0000-0000-0000-000000000411', accrualEffectiveDate: '2026-08-04' },
            { ...allocation, id: '00000000-0000-0000-0000-000000000312', amountCents: 3_000, accrualTransactionId: '00000000-0000-0000-0000-000000000413', accrualEffectiveDate: '2026-08-12' },
          ],
        },
        { ...accrualRow, id: '00000000-0000-0000-0000-000000000413', effectiveDate: '2026-08-12', signedAmountCents: 3_000, runningBalanceCents: -1_000 },
      ],
    }));
    payouts.getPayoutAllocations.mockResolvedValue(allocations({ unappliedCreditCents: 1_000 }));
    renderPayouts();

    const paydays = await screen.findByRole('region', { name: 'Paydays' });
    const weeks = within(paydays).getByRole('list', { name: 'Weeks settled by the Aug 8, 2026 payout' });
    expect(within(weeks).getByText('Week of Aug 3 – 9, 2026')).toBeVisible();
    expect(within(weeks).getByText('Week of Aug 10 – 16, 2026')).toBeVisible();
    expect(within(weeks).getByText('Unapplied credit')).toBeVisible();
    expect(within(weeks).getByText('$10.00')).toBeVisible();
    const balance = screen.getByTestId('balance-card');
    expect(await within(balance).findByText('Unapplied credit')).toBeVisible();
    expect(within(balance).getByText('Unapplied credit').nextSibling).toHaveTextContent('$10.00');
  });

  it('shows what a payout settled of the opening balance', async () => {
    const base = snapshot();
    const openingId = base.transactions[0].id;
    payouts.getPayoutLedger.mockResolvedValue(snapshot({
      accruedDueBackCents: 0,
      balanceCents: 3_000,
      transactions: [
        { ...base.transactions[0], kind: 'opening', reason: 'Opening balance', signedAmountCents: 5_000, runningBalanceCents: 5_000 },
        {
          ...base.transactions[1],
          signedAmountCents: -2_000,
          runningBalanceCents: 3_000,
          allocations: [{ ...base.transactions[1].allocations[0], amountCents: 2_000, accrualTransactionId: openingId }],
        },
      ],
    }));
    renderPayouts();

    const paydays = await screen.findByRole('region', { name: 'Paydays' });
    const weeks = within(paydays).getByRole('list', { name: 'Weeks settled by the Aug 6, 2026 payout' });
    expect(within(weeks).getAllByRole('listitem')).toHaveLength(1);
    expect(within(weeks).getByText('Opening balance')).toBeVisible();
    expect(within(weeks).getByText('$20.00')).toBeVisible();
    expect(within(paydays).queryByText(/credit/i)).toBeNull();
    const activity = screen.getByRole('region', { name: 'Ledger activity' });
    expect(within(activity).getByText('$20.00 applied to the opening balance')).toBeVisible();
  });

  it('shows no unapplied credit line when every payout is applied', async () => {
    renderPayouts();

    const balance = await screen.findByTestId('balance-card');
    await waitFor(() => expect(payouts.getPayoutAllocations).toHaveBeenCalledWith(householdId));
    expect(within(balance).queryByText('Unapplied credit')).toBeNull();
  });

  it('settles the oldest due-back first unless shifts are chosen', async () => {
    const user = userEvent.setup();
    renderPayouts();
    await screen.findByRole('heading', { name: 'Record payout' });
    expect(await screen.findByLabelText('Apply to')).toHaveValue('oldest');
    expect(screen.queryByRole('group', { name: 'Shifts' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '30' } });

    await user.click(screen.getByRole('button', { name: 'Record payout' }));

    await waitFor(() => expect(payouts.recordLedgerTransaction).toHaveBeenCalledOnce());
    expect(payouts.recordLedgerTransaction.mock.calls[0][0]).not.toHaveProperty('targets');
  });

  it('records a payout for the shifts chosen, with their due-back total', async () => {
    const user = userEvent.setup();
    renderPayouts();
    await screen.findByRole('heading', { name: 'Record payout' });
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-08-06' } });
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '42.30' } });
    await user.selectOptions(await screen.findByLabelText('Apply to'), 'chosen');

    const shifts = screen.getByRole('group', { name: 'Shifts' });
    // Newest first, each with its full due-back, paid or not.
    expect(within(shifts).getAllByRole('checkbox').map((box) => box.closest('label')?.textContent)).toEqual([
      'Aug 3, 2026 $26.15 due back · $26.15 remaining',
      'Aug 2, 2026 $19.85 due back · $16.00 remaining',
      'Aug 1, 2026 $22.45 due back · $0.00 remaining',
    ]);
    await user.click(within(shifts).getByRole('checkbox', { name: 'Aug 1, 2026 $22.45' }));
    await user.click(within(shifts).getByRole('checkbox', { name: 'Aug 2, 2026 $19.85' }));
    expect(within(shifts).getByText('Selected').nextSibling).toHaveTextContent('$42.30');
    await user.click(screen.getByRole('button', { name: 'Record payout' }));

    await waitFor(() => expect(payouts.recordLedgerTransaction).toHaveBeenCalledOnce());
    expect(payouts.recordLedgerTransaction).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'payout',
      signedAmountCents: -4_230,
      targets: { shiftIds: [shiftB, shiftA] },
    }));
    // The next payout starts from oldest first again, with nothing chosen.
    expect(await screen.findByRole('status')).toHaveTextContent('Payout recorded');
    expect(screen.getByLabelText('Apply to')).toHaveValue('oldest');
    expect(screen.queryByRole('group', { name: 'Shifts' })).toBeNull();
  });

  it('retries an unconfirmed payout for an old shift with the same key and shifts after a refresh', async () => {
    const user = userEvent.setup();
    const oldShift = '00000000-0000-0000-0000-000000000504';
    const owedOld = { transactionId: '00000000-0000-0000-0000-000000000604', kind: 'accrual' as const, shiftId: oldShift, effectiveDate: '2026-08-10', amountCents: 1_985, paidCents: 0 };
    payouts.getPayoutAllocations.mockResolvedValue(allocations({ claims: [owedOld] }));
    payouts.recordLedgerTransaction
      .mockRejectedValueOnce(Object.assign(new Error('unknown'), { kind: 'unknown' }))
      .mockResolvedValueOnce(payoutResult);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <PayoutsPage />
      </QueryClientProvider>,
    );
    await screen.findByRole('heading', { name: 'Record payout' });
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-11-02' } });
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '19.85' } });
    await user.selectOptions(await screen.findByLabelText('Apply to'), 'chosen');
    await user.click(screen.getByRole('checkbox', { name: 'Aug 10, 2026 $19.85' }));

    await user.click(screen.getByRole('button', { name: 'Record payout' }));
    await screen.findByRole('alert');
    // The first attempt did land: a refresh now shows the old shift paid, which
    // alone would take it off the list of shifts on offer.
    payouts.getPayoutAllocations.mockResolvedValue(allocations({ claims: [{ ...owedOld, paidCents: 1_985 }] }));
    await queryClient.invalidateQueries();
    await waitFor(() => expect(payouts.getPayoutAllocations).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('group', { name: 'Shifts' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry previous payout' }));

    await waitFor(() => expect(payouts.recordLedgerTransaction).toHaveBeenCalledTimes(2));
    const [first, second] = payouts.recordLedgerTransaction.mock.calls.map(([record]) => record);
    expect(second.targets).toEqual({ shiftIds: [oldShift] });
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
  });

  it('asks for a shift before recording a payout for chosen shifts', async () => {
    const user = userEvent.setup();
    renderPayouts();
    await screen.findByRole('heading', { name: 'Record payout' });
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '30' } });
    await user.selectOptions(await screen.findByLabelText('Apply to'), 'chosen');

    await user.click(screen.getByRole('button', { name: 'Record payout' }));

    expect(screen.getByText('Choose the shifts this payout was for.')).toBeVisible();
    expect(payouts.recordLedgerTransaction).not.toHaveBeenCalled();
  });

  it('blocks new payouts while allocation mode loads or fails and enables them after retry', async () => {
    const user = userEvent.setup();
    let rejectAllocations!: (error: Error) => void;
    payouts.getPayoutAllocations.mockReturnValueOnce(new Promise((_, reject) => { rejectAllocations = reject; }));
    renderPayouts();
    await screen.findByRole('heading', { name: 'Record payout' });
    expect(screen.getByRole('status')).toHaveTextContent('Loading allocation mode');
    await waitFor(() => expect(payouts.getPayoutAllocations).toHaveBeenCalled());
    expect(screen.queryByLabelText('Apply to')).toBeNull();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '30' } });
    const submit = screen.getByRole('button', { name: 'Record payout' });
    expect(submit).toBeDisabled();
    fireEvent.submit(submit.closest('form')!);
    expect(payouts.recordLedgerTransaction).not.toHaveBeenCalled();

    rejectAllocations(new Error('unavailable'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load allocation mode');
    expect(submit).toBeDisabled();
    fireEvent.submit(submit.closest('form')!);
    expect(payouts.recordLedgerTransaction).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Retry allocation mode' }));
    await screen.findByLabelText('Apply to');
    expect(submit).toBeEnabled();
    await user.click(submit);

    await waitFor(() => expect(payouts.recordLedgerTransaction).toHaveBeenCalledOnce());
    expect(payouts.recordLedgerTransaction.mock.calls[0][0]).not.toHaveProperty('targets');
  });

  it('works as before until the household moves to the allocation rule', async () => {
    const user = userEvent.setup();
    const base = snapshot();
    const [accrualRow, payoutRow] = base.transactions;
    // The old matching left $40 of a $100 payout unmatched.
    payouts.getPayoutLedger.mockResolvedValue(snapshot({
      balanceCents: -4_000,
      transactions: [
        { ...accrualRow, signedAmountCents: 6_000, runningBalanceCents: 6_000 },
        { ...payoutRow, signedAmountCents: -10_000, runningBalanceCents: -4_000, allocations: [{ ...payoutRow.allocations[0], amountCents: 6_000 }] },
      ],
    }));
    payouts.getPayoutAllocations.mockResolvedValue(allocations({ ruleAdopted: false, unappliedCreditCents: 4_000 }));
    renderPayouts();

    const paydays = await screen.findByRole('region', { name: 'Paydays' });
    await waitFor(() => expect(payouts.getPayoutAllocations).toHaveBeenCalled());
    expect(within(paydays).getByText('Not matched to shift due-back')).toBeVisible();
    expect(within(paydays).queryByText('Unapplied credit')).toBeNull();
    expect(within(screen.getByTestId('balance-card')).queryByText('Unapplied credit')).toBeNull();
    expect(screen.queryByLabelText('Apply to')).toBeNull();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '30' } });

    await user.click(screen.getByRole('button', { name: 'Record payout' }));

    await waitFor(() => expect(payouts.recordLedgerTransaction).toHaveBeenCalledOnce());
    expect(payouts.recordLedgerTransaction.mock.calls[0][0]).not.toHaveProperty('targets');
  });

  it('blocks payouts while revalidating a cached legacy mode', async () => {
    let resolveAllocations!: (value: PayoutAllocations) => void;
    payouts.getPayoutAllocations.mockReturnValueOnce(new Promise((resolve) => { resolveAllocations = resolve; }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['payouts', householdId, 'allocations'], allocations({ ruleAdopted: false }));
    render(<QueryClientProvider client={queryClient}><PayoutsPage /></QueryClientProvider>);
    const submit = await screen.findByRole('button', { name: 'Record payout' });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '30' } });
    fireEvent.submit(submit.closest('form')!);
    expect(payouts.recordLedgerTransaction).not.toHaveBeenCalled();
    resolveAllocations(allocations());
    expect(await screen.findByLabelText('Apply to')).toBeVisible();
    expect(submit).toBeEnabled();
  });

  it('offers no shift choice for an adjustment', async () => {
    const user = userEvent.setup();
    renderPayouts();
    await screen.findByRole('heading', { name: 'Record payout' });
    await screen.findByLabelText('Apply to');

    await user.selectOptions(screen.getByLabelText('Type'), 'adjustment');

    expect(screen.queryByLabelText('Apply to')).toBeNull();
  });

  it('registers the ledger page at the Payouts navigation route', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/payouts']}>
          <AppRoutes />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('heading', { name: 'Payouts' })).toBeVisible();
  });

  it('renders a negative balance as an explicit credit and never as an error', async () => {
    payouts.getPayoutLedger.mockResolvedValue(snapshot({ balanceCents: -1_250 }));
    renderPayouts();

    expect(await within(await screen.findByTestId('balance-card')).findByText('Credit')).toBeVisible();
    expect(within(screen.getByTestId('balance-card')).getByText('$12.50')).toBeVisible();
    expect(screen.getByTestId('balance-card')).toHaveClass('balance-card--credit');
  });

  it('renders zero as settled', async () => {
    payouts.getPayoutLedger.mockResolvedValue(snapshot({ balanceCents: 0 }));
    renderPayouts();

    expect(await within(await screen.findByTestId('balance-card')).findByText('Settled')).toBeVisible();
    expect(within(screen.getByTestId('balance-card')).getByText('$0.00')).toBeVisible();
  });

  it('shows the February -75.01 only as labelled imported historical reconciliation evidence', async () => {
    payouts.getPayoutLedger.mockResolvedValue(snapshot({
      historicalEvidence: [{
        recordedCents: -7_501,
        sourceFile: 'Tips JanFebMar 2026.md',
        line: 124,
        text: '-75.01 for due back overage from the week previous',
      }],
    }));
    renderPayouts();

    expect(await screen.findByText('Legacy historical reconciliation')).toBeVisible();
    expect(screen.getByText(/-\$75\.01.*Tips JanFebMar 2026\.md:124/)).toBeVisible();
  });

  it('offers an explicit zero opening balance when the live ledger has not started', async () => {
    const user = userEvent.setup();
    payouts.getPayoutLedger.mockResolvedValue(snapshot({ ledgerStarted: false, ledgerStartedOn: null, accruedDueBackCents: 0, balanceCents: 0, transactions: [] }));
    renderPayouts();

    expect(await screen.findByRole('heading', { name: 'Start ledger' })).toBeVisible();
    const opening = screen.getByLabelText('Opening balance');
    fireEvent.change(opening, { target: { value: '0' } });
    await user.click(screen.getByRole('button', { name: 'Save opening balance' }));

    await waitFor(() => expect(payouts.recordLedgerTransaction).toHaveBeenCalledOnce());
    expect(payouts.recordLedgerTransaction).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'opening', signedAmountCents: 0,
    }));
  });

  it('requires a nonblank reason for a signed adjustment before submitting', async () => {
    const user = userEvent.setup();
    renderPayouts();
    await screen.findByRole('heading', { name: 'Record payout' });

    await user.selectOptions(screen.getByLabelText('Type'), 'adjustment');
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '-2.50' } });
    await user.click(screen.getByRole('button', { name: 'Record adjustment' }));

    expect(screen.getByText('An adjustment reason is required.')).toBeVisible();
    expect(payouts.recordLedgerTransaction).not.toHaveBeenCalled();
  });

  it('records a negative signed adjustment only after its reason is supplied', async () => {
    const user = userEvent.setup();
    renderPayouts();
    await screen.findByRole('heading', { name: 'Record payout' });

    await user.selectOptions(screen.getByLabelText('Type'), 'adjustment');
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '-2.50' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Correct duplicate count' } });
    await user.click(screen.getByRole('button', { name: 'Record adjustment' }));

    await waitFor(() => expect(payouts.recordLedgerTransaction).toHaveBeenCalledOnce());
    expect(payouts.recordLedgerTransaction).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'adjustment',
      signedAmountCents: -250,
      reason: 'Correct duplicate count',
    }));
  });

  it('blocks a synchronous duplicate submit while a payout request is in flight', async () => {
    const user = userEvent.setup();
    let resolveRecord!: (value: LedgerResult) => void;
    payouts.recordLedgerTransaction.mockReturnValue(new Promise((resolve) => { resolveRecord = resolve; }));
    renderPayouts();
    await screen.findByRole('heading', { name: 'Record payout' });
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '30' } });

    const button = screen.getByRole('button', { name: 'Record payout' });
    await user.click(button);
    fireEvent.submit(button.closest('form')!);
    expect(payouts.recordLedgerTransaction).toHaveBeenCalledOnce();

    resolveRecord(payoutResult);
    expect(await screen.findByRole('status')).toHaveTextContent('Payout recorded');
  });

  it('clears a recorded payout and requires an amount for the next payout', async () => {
    const user = userEvent.setup();
    renderPayouts();
    const button = await screen.findByRole('button', { name: 'Record payout' });
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '30' } });
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'First deposit' } });

    await user.click(button);
    expect(await screen.findByRole('status')).toHaveTextContent('Payout recorded');
    expect(screen.getByLabelText('Amount')).toHaveValue('');
    expect(screen.getByLabelText('Note')).toHaveValue('');
    await user.click(button);
    expect(payouts.recordLedgerTransaction).toHaveBeenCalledOnce();
  });

  it('retries the exact payout after a reload in the same auth session', async () => {
    const userId = '00000000-0000-0000-0000-000000000001';
    recordAuthSession('SIGNED_IN', userId, 'same-session');
    try {
      const user = userEvent.setup();
      const committed = new Map<string, LedgerCommand>();
      payouts.recordLedgerTransaction.mockImplementation(async (command: LedgerCommand) => {
        if (committed.has(command.idempotencyKey)) return payoutResult;
        committed.set(command.idempotencyKey, command);
        throw Object.assign(new Error('Response lost after commit'), { kind: 'unknown' });
      });
      const first = renderPayouts();
      await screen.findByRole('heading', { name: 'Record payout' });
      fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-08-06' } });
      fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '30.00' } });
      await user.selectOptions(await screen.findByLabelText('Apply to'), 'chosen');
      await user.click(screen.getAllByRole('checkbox')[0]);
      await user.click(screen.getByRole('button', { name: 'Record payout' }));
      await screen.findByRole('alert');
      const original = payouts.recordLedgerTransaction.mock.calls[0][0];
      expect(original.targets).toBeDefined();
      first.unmount();

      payouts.getPayoutAllocations.mockRejectedValue(new Error('offline'));
      renderPayouts();
      const retry = await screen.findByRole('button', { name: 'Retry previous payout' });
      expect(payouts.recordLedgerTransaction).toHaveBeenCalledOnce();
      await user.click(retry);
      expect(payouts.recordLedgerTransaction).toHaveBeenNthCalledWith(2, original);
      expect(await screen.findByRole('status')).toHaveTextContent('Payout recorded');
      expect(committed.size).toBe(1);
    } finally {
      recordAuthSession('SIGNED_OUT', null);
    }
  });

  it('reuses an idempotency key after an ambiguous failure and rotates it after a definitive rejection', async () => {
    const user = userEvent.setup();
    payouts.recordLedgerTransaction
      .mockRejectedValueOnce(Object.assign(new Error('unknown'), { kind: 'unknown' }))
      .mockRejectedValueOnce(Object.assign(new Error('rejected'), { kind: 'rejected' }))
      .mockResolvedValueOnce(payoutResult);
    renderPayouts();
    await screen.findByRole('heading', { name: 'Record payout' });
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '30' } });

    await user.click(screen.getByRole('button', { name: 'Record payout' }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Retry previous payout' }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Record payout' }));

    await waitFor(() => expect(payouts.recordLedgerTransaction).toHaveBeenCalledTimes(3));
    const [first, second, third] = payouts.recordLedgerTransaction.mock.calls.map(([record]) => record);
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(third.idempotencyKey).not.toBe(second.idempotencyKey);
  });

  it('requires confirmation of the previous payout before accepting a new payout', async () => {
    const user = userEvent.setup();
    payouts.recordLedgerTransaction.mockRejectedValueOnce(Object.assign(new Error('unknown'), { kind: 'unknown' }));
    renderPayouts();
    await screen.findByRole('heading', { name: 'Record payout' });

    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '30' } });
    await user.click(screen.getByRole('button', { name: 'Record payout' }));
    const retry = await screen.findByRole('button', { name: 'Retry previous payout' });
    expect(screen.queryByLabelText('Amount')).not.toBeInTheDocument();
    await user.click(retry);
    expect(await screen.findByRole('status')).toHaveTextContent('Payout recorded');
    expect(payouts.recordLedgerTransaction.mock.calls[1][0]).toEqual(payouts.recordLedgerTransaction.mock.calls[0][0]);
  });

  it('refetches the authoritative ledger after a definitive rejection', async () => {
    const user = userEvent.setup();
    payouts.recordLedgerTransaction.mockRejectedValueOnce(Object.assign(new Error('rejected'), { kind: 'rejected' }));
    renderPayouts();
    await screen.findByRole('heading', { name: 'Record payout' });
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '30' } });

    await user.click(screen.getByRole('button', { name: 'Record payout' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('rejected');
    await waitFor(() => expect(payouts.getPayoutLedger).toHaveBeenCalledTimes(2));
  });

  it('does not update after unmount when a pending request rejects', async () => {
    const user = userEvent.setup();
    let rejectRecord!: (error: Error) => void;
    payouts.recordLedgerTransaction.mockReturnValue(new Promise((_, reject) => { rejectRecord = reject; }));
    const rendered = renderPayouts();
    await screen.findByRole('heading', { name: 'Record payout' });
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '30' } });
    await user.click(screen.getByRole('button', { name: 'Record payout' }));
    rendered.unmount();
    rejectRecord(Object.assign(new Error('rejected'), { kind: 'rejected' }));

    await Promise.resolve();
    expect(payouts.getPayoutLedger).toHaveBeenCalledOnce();
  });

  it('auto-matches a unique unpaid shift subset (using partial remainingCents) and submits those targets', async () => {
    const user = userEvent.setup();
    renderPayouts();
    await screen.findByRole('heading', { name: 'Record payout' });
    await screen.findByLabelText('Apply to');

    // Default fixture: shiftB has 1_600 remaining (1_985 - 385), shiftC has 2_615 remaining -> 4_215 ($42.15).
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-08-06' } });
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '42.15' } });
    const matchButton = screen.getByRole('button', { name: 'Match shifts' });
    await user.click(matchButton);

    const submit = screen.getByRole('button', { name: 'Record payout' });
    expect(submit).toBeDisabled();
    fireEvent.submit(submit.closest('form')!);
    expect(payouts.recordLedgerTransaction).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Apply to')).toHaveValue('oldest');
    await user.click(screen.getByRole('button', {
      name: 'Confirm Aug 2, 2026: $16.00 remaining · Aug 3, 2026: $26.15 remaining',
    }));

    expect(screen.getByLabelText('Apply to')).toHaveValue('chosen');
    const shifts = screen.getByRole('group', { name: 'Shifts' });
    expect(within(shifts).getByRole('checkbox', { name: 'Aug 3, 2026 $26.15' })).toBeChecked();
    expect(within(shifts).getByRole('checkbox', { name: 'Aug 2, 2026 $19.85' })).toBeChecked();
    expect(within(shifts).getByRole('checkbox', { name: 'Aug 1, 2026 $22.45' })).not.toBeChecked();

    await user.click(screen.getByRole('button', { name: 'Record payout' }));
    await waitFor(() => expect(payouts.recordLedgerTransaction).toHaveBeenCalledOnce());
    expect(payouts.recordLedgerTransaction).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'payout',
      signedAmountCents: -4_215,
      targets: { shiftIds: [shiftC, shiftB] },
    }));
  });

  it('shows up to 3 selectable match chips when auto-match is ambiguous and applies the chosen chip', async () => {
    const user = userEvent.setup();
    const shiftD = '00000000-0000-0000-0000-000000000504';
    const shiftE = '00000000-0000-0000-0000-000000000505';
    payouts.getPayoutAllocations.mockResolvedValue(allocations({
      claims: [
        { transactionId: '00000000-0000-0000-0000-000000000601', kind: 'accrual', shiftId: shiftA, effectiveDate: '2026-08-01', amountCents: 2_000, paidCents: 0 },
        { transactionId: '00000000-0000-0000-0000-000000000602', kind: 'accrual', shiftId: shiftB, effectiveDate: '2026-08-02', amountCents: 2_000, paidCents: 0 },
        { transactionId: '00000000-0000-0000-0000-000000000603', kind: 'accrual', shiftId: shiftC, effectiveDate: '2026-08-03', amountCents: 3_000, paidCents: 0 },
        { transactionId: '00000000-0000-0000-0000-000000000604', kind: 'accrual', shiftId: shiftD, effectiveDate: '2026-08-04', amountCents: 5_000, paidCents: 0 },
        { transactionId: '00000000-0000-0000-0000-000000000605', kind: 'accrual', shiftId: shiftE, effectiveDate: '2026-08-05', amountCents: 5_000, paidCents: 0 },
      ],
    }));
    renderPayouts();
    await screen.findByRole('heading', { name: 'Record payout' });
    await screen.findByLabelText('Apply to');

    // $50.00 matches contiguous [Aug 2, Aug 3], [Aug 4], [Aug 5], and non-contiguous [Aug 1, Aug 3].
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '50' } });
    await user.click(screen.getByRole('button', { name: 'Match shifts' }));

    const matchGroup = screen.getByRole('group', { name: 'Matching shift sets' });
    const chips = within(matchGroup).getAllByRole('button', { name: /^Confirm / });
    expect(chips.map((chip) => chip.textContent)).toEqual([
      'Confirm Aug 2, 2026: $20.00 remaining · Aug 3, 2026: $30.00 remaining',
      'Confirm Aug 4, 2026: $50.00 remaining',
      'Confirm Aug 5, 2026: $50.00 remaining',
    ]);

    await user.click(chips[0]);
    expect(screen.getByLabelText('Apply to')).toHaveValue('chosen');
    const shifts = screen.getByRole('group', { name: 'Shifts' });
    expect(within(shifts).getByRole('checkbox', { name: 'Aug 2, 2026 $20.00' })).toBeChecked();
    expect(within(shifts).getByRole('checkbox', { name: 'Aug 3, 2026 $30.00' })).toBeChecked();
    expect(within(shifts).getByRole('checkbox', { name: 'Aug 1, 2026 $20.00' })).not.toBeChecked();
  });

  it('hides Match shifts for opening-balance-only amounts, adjustments, and households off the allocation rule', async () => {
    const user = userEvent.setup();
    payouts.getPayoutAllocations.mockResolvedValue(allocations({
      claims: [
        { transactionId: '00000000-0000-0000-0000-000000000600', kind: 'opening', shiftId: null, effectiveDate: '2026-07-31', amountCents: 4_500, paidCents: 0 },
        { transactionId: '00000000-0000-0000-0000-000000000601', kind: 'accrual', shiftId: shiftA, effectiveDate: '2026-08-01', amountCents: 2_000, paidCents: 0 },
      ],
    }));
    renderPayouts();
    await screen.findByRole('heading', { name: 'Record payout' });
    await screen.findByLabelText('Apply to');

    // Matches opening balance only -> must stay hidden.
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '45' } });
    expect(screen.queryByRole('button', { name: 'Match shifts' })).toBeNull();

    // Matches shiftA, then switching to adjustment hides it.
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '20' } });
    expect(screen.getByRole('button', { name: 'Match shifts' })).toBeVisible();
    await user.selectOptions(screen.getByLabelText('Type'), 'adjustment');
    expect(screen.queryByRole('button', { name: 'Match shifts' })).toBeNull();
  });

  it('shows the 14d+ unpaid aging badge in Paydays only for unpaid shifts older than 14 days', async () => {
    const today = edmontonToday();
    const agedDate = shiftPlainDate(today, -15);
    const boundaryDate = shiftPlainDate(today, -14);
    const paidOldDate = shiftPlainDate(today, -20);
    const base = snapshot();
    const [accrualRow, payoutRow] = base.transactions;
    payouts.getPayoutLedger.mockResolvedValue(snapshot({
      transactions: [
        { ...accrualRow, id: '00000000-0000-0000-0000-000000000421', effectiveDate: paidOldDate, signedAmountCents: 2_000, runningBalanceCents: 2_000 },
        { ...accrualRow, id: '00000000-0000-0000-0000-000000000422', effectiveDate: agedDate, signedAmountCents: 3_500, runningBalanceCents: 5_500 },
        { ...accrualRow, id: '00000000-0000-0000-0000-000000000423', effectiveDate: boundaryDate, signedAmountCents: 1_800, runningBalanceCents: 7_300 },
        {
          ...payoutRow,
          id: '00000000-0000-0000-0000-000000000424',
          effectiveDate: today,
          signedAmountCents: -2_000,
          runningBalanceCents: 5_300,
          allocations: [{
            id: '00000000-0000-0000-0000-000000000321',
            amountCents: 2_000,
            accrualTransactionId: '00000000-0000-0000-0000-000000000421',
            accrualEffectiveDate: paidOldDate,
          }],
        },
      ],
    }));
    renderPayouts();

    const paydays = await screen.findByRole('region', { name: 'Paydays' });
    const agedList = within(paydays).getByRole('list', { name: 'Unpaid shifts older than 14 days' });
    expect(within(agedList).getAllByRole('listitem')).toHaveLength(1);
    expect(within(agedList).getByText('14d+ unpaid')).toBeVisible();
    expect(within(agedList).getByText('$35.00')).toBeVisible();
  });
});
