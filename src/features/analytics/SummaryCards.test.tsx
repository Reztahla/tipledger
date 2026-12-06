import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SummaryCards } from './SummaryCards';
import type { ReportSummary } from './types';

function summary(overrides: Partial<ReportSummary> = {}): ReportSummary {
  return {
    durationMinutes: 300,
    normalMinutes: 120,
    supervisorMinutes: 180,
    grossWageCents: 5_600,
    deductionCents: 500,
    netWageCents: 5_100,
    dueBackCents: 2_200,
    cashCents: 2_100,
    totalTipCents: 4_300,
    grossEarningsCents: 9_900,
    netRecordedEarningsCents: 9_400,
    shiftCount: 3,
    tipsPerHourCents: 860,
    grossPerHourCents: 1_980,
    outstandingBalanceCents: 0,
    recentShift: null,
    rollingEarnings: [],
    ...overrides,
  };
}

function tile(label: string): HTMLElement {
  return screen.getByText(label, { selector: '.metric__label' }).closest('article')!;
}

describe('SummaryCards', () => {
  it('gives earnings per hour its own tile, from the reported gross per hour', () => {
    render(<SummaryCards summary={summary()} />);

    expect(within(tile('Earnings per hour')).getByText('$19.80')).toBeVisible();
  });

  it.each([
    { cents: 4_000, label: 'Total owed', value: '$40.00' },
    { cents: 0, label: 'Settled', value: '$0.00' },
    { cents: -2_500, label: 'Credit', value: '$25.00' },
  ])('names a balance of $cents cents $label, as the Payouts card does', ({ cents, label, value }) => {
    render(<SummaryCards summary={summary({ outstandingBalanceCents: cents })} />);

    const card = screen.getByTestId('ledger-balance-card');
    expect(within(card).getByText(label, { selector: '.metric__label' })).toBeVisible();
    expect(within(card).getByText(value, { selector: '.metric__value' })).toBeVisible();
  });

  it('keeps tips per hour beside it', () => {
    render(<SummaryCards summary={summary()} />);

    expect(within(tile('Tips per hour')).getByText('$8.60')).toBeVisible();
    expect(tile('Tips per hour')).not.toHaveTextContent('$19.80');
  });

  it('shows a dash for both per-hour figures when no hours were worked', () => {
    render(<SummaryCards summary={summary({
      durationMinutes: 0,
      normalMinutes: 0,
      supervisorMinutes: 0,
      tipsPerHourCents: null,
      grossPerHourCents: null,
    })} />);

    expect(within(tile('Earnings per hour')).getByText('—')).toBeVisible();
    expect(within(tile('Tips per hour')).getByText('—')).toBeVisible();
  });

  it('shows a zero rate as money, not a dash, when hours earned nothing', () => {
    render(<SummaryCards summary={summary({ tipsPerHourCents: 0, grossPerHourCents: 0 })} />);

    expect(within(tile('Earnings per hour')).getByText('$0.00')).toBeVisible();
  });
});
