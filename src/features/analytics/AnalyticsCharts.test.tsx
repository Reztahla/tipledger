import { render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubResizeObserver } from '../../test/stubResizeObserver';

// Shows the accessible name EChartsPanel hands ECharts for each chart.
vi.mock('echarts-for-react', () => ({
  default: ({ option }: { option: { aria?: { label?: { description?: string } } } }) => (
    <div data-chart-name={option.aria?.label?.description} data-testid="interactive-chart" />
  ),
}));

import { BestDaysChart } from './BestDaysChart';
import { CumulativeEarningsChart } from './CumulativeEarningsChart';
import { HoursByRoleChart } from './HoursByRoleChart';
import { MonthlyEarningsChart } from './MonthlyEarningsChart';
import { PayoutStatusChart } from './PayoutStatusChart';

type ChartCase = {
  file: string;
  title: string;
  /** Shown in place of the table for a period with no data. Hours by role has none: the API always returns both roles. */
  emptyMessage?: string;
  chart: (withData: boolean) => ReactElement;
};

const charts: ChartCase[] = [
  {
    file: './MonthlyEarningsChart.tsx',
    title: 'Monthly earnings mix',
    emptyMessage: 'No monthly earnings data for this period.',
    chart: (withData) => (
      <MonthlyEarningsChart onDrillDown={vi.fn()} points={withData ? [{ month: '2026-08', grossWageCents: 5_600, dueBackCents: 2_200, cashCents: 0 }] : []} />
    ),
  },
  {
    file: './HoursByRoleChart.tsx',
    title: 'Hours by role',
    chart: (withData) => (
      <HoursByRoleChart onDrillDown={vi.fn()} points={[{ role: 'normal', minutes: withData ? 180 : 0 }, { role: 'supervisor', minutes: 0 }]} />
    ),
  },
  {
    file: './CumulativeEarningsChart.tsx',
    title: 'Cumulative earnings',
    emptyMessage: 'No cumulative earnings data for this period.',
    chart: (withData) => <CumulativeEarningsChart points={withData ? [{ date: '2026-08-04', netRecordedEarningsCents: 9_400 }] : []} />,
  },
  {
    file: './BestDaysChart.tsx',
    title: 'Best days',
    emptyMessage: 'No weekday earnings data for this period.',
    chart: (withData) => (
      <BestDaysChart onDrillDown={vi.fn()} points={withData ? [{ weekday: 5, averageEarningsCents: 9_400, tipsPerHourCents: 1_100 }] : []} />
    ),
  },
  {
    file: './PayoutStatusChart.tsx',
    title: 'Payout status',
    emptyMessage: 'No payout activity for this period.',
    chart: (withData) => (
      <PayoutStatusChart points={withData ? [{ date: '2026-08-04', accruedCents: 1_250, paidCents: 0, creditCents: 0, balanceCents: 1_250 }] : []} />
    ),
  },
];

const emptyCharts = charts.flatMap(({ emptyMessage, ...chart }) => (emptyMessage ? [{ ...chart, emptyMessage }] : []));

function tableName(title: string, drillsDown: boolean): string {
  return `${title}. Use the labelled table below for exact values${drillsDown ? ' and keyboard drill-down controls' : ''}.`;
}

describe('Analytics chart names', () => {
  beforeEach(() => {
    stubResizeObserver();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('covers every chart that renders an EChartsPanel', () => {
    const sources = import.meta.glob<string>('./*.tsx', { eager: true, import: 'default', query: '?raw' });
    const panelCharts = Object.entries(sources)
      .filter(([file, source]) => !file.endsWith('.test.tsx') && source.includes('<EChartsPanel'))
      .map(([file]) => file);

    expect(panelCharts.sort()).toEqual(charts.map(({ file }) => file).sort());
  });

  it.each(charts)('names $title after its heading, and mentions drill-down only when its table has drill-down buttons', async ({ title, chart }) => {
    render(chart(true));
    const section = screen.getByRole('region', { name: title });
    const drillsDown = within(section).queryAllByRole('button').length > 0;

    expect(await within(section).findByTestId('interactive-chart')).toHaveAttribute('data-chart-name', tableName(title, drillsDown));
  });

  it('puts drill-down buttons in exactly the Monthly earnings, Hours by role and Best days tables', async () => {
    render(<>{charts.map(({ title, chart }) => <div key={title}>{chart(true)}</div>)}</>);
    expect(await screen.findAllByTestId('interactive-chart')).toHaveLength(charts.length);

    expect(charts
      .filter(({ title }) => within(screen.getByRole('region', { name: title })).queryAllByRole('button').length > 0)
      .map(({ title }) => title)).toEqual(['Monthly earnings mix', 'Hours by role', 'Best days']);
  });

  it.each(emptyCharts)('names $title as empty, and shows that sentence in place of its table, when it has no data', async ({ title, emptyMessage, chart }) => {
    render(chart(false));
    const section = screen.getByRole('region', { name: title });

    expect(await within(section).findByTestId('interactive-chart')).toHaveAttribute('data-chart-name', `${title}. ${emptyMessage}`);
    expect(within(section).getByText(emptyMessage)).toBeVisible();
    expect(within(section).queryByRole('table')).not.toBeInTheDocument();
  });

  it('keeps the Hours by role table, its drill-down buttons and its name for a period with no time', async () => {
    render(charts.find(({ title }) => title === 'Hours by role')!.chart(false));
    const section = screen.getByRole('region', { name: 'Hours by role' });

    expect(await within(section).findByTestId('interactive-chart')).toHaveAttribute('data-chart-name', tableName('Hours by role', true));
    expect(within(section).getByRole('table', { name: 'Hours by role data' })).toBeVisible();
    expect(within(section).getAllByRole('button')).toHaveLength(2);
  });
});
