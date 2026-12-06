import { describe, expect, it, vi } from 'vitest';
import {
  FALLBACK_CHART_PALETTE,
  buildBestDaysOptions,
  buildCumulativeOptions,
  buildHoursByRoleOptions,
  buildMonthlyEarningsOptions,
  buildPayoutStatusOptions,
  formatCadAxisThousands,
  hoursAxis,
  readChartPalette,
} from './chartOptions';

type TooltipOption = { formatter: (params: unknown) => string };
type ChartOption = {
  animation: boolean;
  aria?: unknown;
  legend: { data: string[] };
  xAxis: { data: string[] };
  series: Array<{
    name: string;
    type: string;
    stack?: string;
    data: Array<number | { value: number; itemStyle?: { decal?: unknown } }>;
    label?: { show: boolean; formatter?: (params: { value: number }) => string };
  }>;
  tooltip: TooltipOption;
};

function option(value: unknown): ChartOption {
  return value as ChartOption;
}

describe('analytics chart option builders', () => {
  it('builds ordered, labelled stacked monthly earnings with exact dollar tooltips and a month drill-down', () => {
    const onDrillDown = vi.fn();
    const chart = option(buildMonthlyEarningsOptions([
      { month: '2026-08', grossWageCents: 5_600, dueBackCents: 2_200, cashCents: 2_100 },
      { month: '2026-07', grossWageCents: 3_401, dueBackCents: 1, cashCents: 0 },
    ], onDrillDown));

    expect(chart.xAxis.data).toEqual(['2026-07', '2026-08']);
    expect(chart.legend.data).toEqual(['Wages', 'Due-back tips', 'Cash kept']);
    expect(chart.series.map(({ name, stack, data }) => ({ name, stack, data }))).toEqual([
      { name: 'Wages', stack: 'earnings', data: [3_401, 5_600] },
      { name: 'Due-back tips', stack: 'earnings', data: [1, 2_200] },
      { name: 'Cash kept', stack: 'earnings', data: [0, 2_100] },
    ]);
    expect(chart.series.every((series) => series.label?.show)).toBe(true);
    expect((chart as unknown as { media: unknown }).media).toEqual([{
      query: { maxWidth: 480 },
      option: { series: [{ label: { show: false } }, { label: { show: false } }, { label: { show: false } }] },
    }]);
    expect((chart as unknown as { yAxis: { axisLabel: { formatter: (n: number) => string } } }).yAxis.axisLabel.formatter(700_000)).toBe('7k');
    expect((chart as unknown as { yAxis: { axisLabel: { formatter: (n: number) => string } } }).yAxis.axisLabel.formatter(5_600)).toBe('56');
    expect((chart as unknown as { toolbox: { show: boolean } }).toolbox.show).toBe(false);
    expect(chart.aria).toBeUndefined();
    expect(chart.tooltip.formatter([{ seriesName: 'Wages', value: 5_600 }])).toContain('Wages: $56.00');

    (chart as unknown as { onDrillDown: (month: string) => void }).onDrillDown('2026-08');
    expect(onDrillDown).toHaveBeenCalledWith('2026-08');
  });

  it('keeps every pattern fill renderable with a flat vertical dash array', () => {
    const charts = [
      buildMonthlyEarningsOptions([{ month: '2026-08', grossWageCents: 1, dueBackCents: 1, cashCents: 1 }], vi.fn()),
      buildHoursByRoleOptions([{ role: 'normal', minutes: 60 }], vi.fn()),
      buildPayoutStatusOptions([{ date: '2026-08-01', accruedCents: 1, paidCents: 1, creditCents: 1, balanceCents: 1 }]),
    ];
    const decals = charts.flatMap((chart) => option(chart).series.flatMap((series) => [
      (series as { itemStyle?: { decal?: { dashArrayY?: unknown } } }).itemStyle?.decal,
      ...series.data.map((point) => (typeof point === 'object' ? point.itemStyle?.decal as { dashArrayY?: unknown } | undefined : undefined)),
    ])).filter(Boolean) as Array<{ dashArrayY: unknown }>;

    expect(decals.length).toBeGreaterThan(0);
    for (const decal of decals) {
      expect(Array.isArray(decal.dashArrayY)).toBe(true);
      expect((decal.dashArrayY as unknown[]).every((entry) => typeof entry === 'number')).toBe(true);
    }
  });

  it('represents both roles, including zero hours, with a pattern and role drill-down', () => {
    const onDrillDown = vi.fn();
    const chart = option(buildHoursByRoleOptions([
      { role: 'normal', minutes: 180 },
      { role: 'supervisor', minutes: 0 },
    ], onDrillDown));

    expect(chart.xAxis.data).toEqual(['Normal', 'Supervisor']);
    expect(chart.series[0]).toMatchObject({ name: 'Hours worked', type: 'bar' });
    expect(chart.series[0]?.data).toHaveLength(2);
    expect(chart.series[0]?.data[0]).toMatchObject({ value: 180, itemStyle: { decal: expect.anything() } });

    (chart as unknown as { onDrillDown: (role: 'normal' | 'supervisor') => void }).onDrillDown('supervisor');
    expect(onDrillDown).toHaveBeenCalledWith('supervisor');
  });

  it('puts hours-axis ticks on whole hours so every label is exact and distinct', () => {
    const format = (axis: Record<string, unknown>) => (axis.axisLabel as { formatter: (value: number) => string }).formatter;

    const short = hoursAxis(FALLBACK_CHART_PALETTE, [150, 30]);
    expect(short).toMatchObject({ min: 0, interval: 60, max: 180 });
    expect([0, 60, 120, 180].map(format(short))).toEqual(['0h', '1h', '2h', '3h']);

    const month = hoursAxis(FALLBACK_CHART_PALETTE, [3_900, 1_260]);
    expect(month).toMatchObject({ min: 0, interval: 1_200, max: 4_800 });
    expect([1_200, 2_400].map(format(month))).toEqual(['20h', '40h']);

    expect(hoursAxis(FALLBACK_CHART_PALETTE, [0, 0])).toMatchObject({ interval: 60, max: 60 });
  });

  it('labels an hours tooltip from ECharts axis metadata instead of the series-row position', () => {
    const chart = option(buildHoursByRoleOptions([
      { role: 'normal', minutes: 120 },
      { role: 'supervisor', minutes: 180 },
    ], vi.fn()));

    expect(chart.tooltip.formatter([{
      axisValue: 'Supervisor',
      dataIndex: 1,
      seriesName: 'Hours worked',
      value: 180,
    }])).toBe('Supervisor: 3h 00m');
  });

  it('orders cumulative points chronologically and retains exact integer cents rather than floating money', () => {
    const chart = option(buildCumulativeOptions([
      { date: '2026-08-03', netRecordedEarningsCents: 9_007_199_254_740_991 },
      { date: '2026-08-01', netRecordedEarningsCents: 1 },
      { date: '2026-08-02', netRecordedEarningsCents: 100 },
    ]));

    expect(chart.xAxis.data).toEqual(['2026-08-01', '2026-08-02', '2026-08-03']);
    expect(chart.series[0]?.data).toEqual([1, 100, 9_007_199_254_740_991]);
    expect(chart.tooltip.formatter([{ value: 9_007_199_254_740_991 }])).toContain('$90,071,992,547,409.91');
  });

  it('labels weekday averages, preserves sub-dollar values, and drills into the ISO weekday', () => {
    const onDrillDown = vi.fn();
    const chart = option(buildBestDaysOptions([
      { weekday: 7, averageEarningsCents: 1_050, tipsPerHourCents: 777 },
      { weekday: 1, averageEarningsCents: -1, tipsPerHourCents: 0 },
    ], onDrillDown));

    expect(chart.xAxis.data).toEqual(['Monday', 'Sunday']);
    expect(chart.legend.data).toEqual(['Average earnings', 'Tips per hour']);
    expect(chart.series[0]?.data).toEqual([-1, 1_050]);
    expect(chart.series[0]?.label?.formatter?.({ value: -1 })).toBe('-$0.01');

    (chart as unknown as { onDrillDown: (weekday: number) => void }).onDrillDown(7);
    expect(onDrillDown).toHaveBeenCalledWith(7);
  });

  it('distinguishes accrued, payout, credit, and balance amounts in payout status, including a negative credit balance', () => {
    const chart = option(buildPayoutStatusOptions([
      { date: '2026-08-04', accruedCents: 0, paidCents: 4_000, creditCents: 0, balanceCents: 4_000 },
      { date: '2026-08-01', accruedCents: 3_000, paidCents: 0, creditCents: 2_500, balanceCents: -2_500 },
    ]));

    expect(chart.xAxis.data).toEqual(['2026-08-01', '2026-08-04']);
    expect(chart.legend.data).toEqual(['Due-back accrued', 'Payouts received', 'Credits', 'Ledger balance']);
    expect(chart.series.map((series) => series.data)).toEqual([
      [3_000, 0],
      [0, 4_000],
      [2_500, 0],
      [-2_500, 4_000],
    ]);
    expect(chart.tooltip.formatter([{ seriesName: 'Ledger balance', value: -2_500 }])).toContain('Ledger balance: -$25.00');
  });

  it('leaves naming to EChartsPanel, and sets onDrillDown only on the charts with drill-down tables', () => {
    // EChartsPanel builds every chart's aria option, and mentions drill-down
    // controls in its name only when the option has onDrillDown.
    const charts = {
      monthly: buildMonthlyEarningsOptions([{ month: '2026-08', grossWageCents: 5_600, dueBackCents: 0, cashCents: 0 }], vi.fn()),
      hoursByRole: buildHoursByRoleOptions([{ role: 'normal', minutes: 180 }], vi.fn()),
      bestDays: buildBestDaysOptions([{ weekday: 5, averageEarningsCents: 9_400, tipsPerHourCents: 1_100 }], vi.fn()),
      cumulative: buildCumulativeOptions([{ date: '2026-08-04', netRecordedEarningsCents: 9_400 }]),
      payoutStatus: buildPayoutStatusOptions([{ date: '2026-08-04', accruedCents: 1_250, paidCents: 0, creditCents: 0, balanceCents: 1_250 }]),
    };

    for (const chart of Object.values(charts)) {
      expect(option(chart).aria).toBeUndefined();
    }
    expect(Object.entries(charts).filter(([, chart]) => chart.onDrillDown !== undefined).map(([name]) => name))
      .toEqual(['monthly', 'hoursByRole', 'bestDays']);
  });

  it('returns accessible empty chart options without synthetic points and honours reduced motion', () => {
    const chart = option(buildMonthlyEarningsOptions([], vi.fn(), { reducedMotion: true }));

    expect(chart.animation).toBe(false);
    expect(chart.xAxis.data).toEqual([]);
    expect(chart.series.map((series) => series.data)).toEqual([[], [], []]);
    expect(chart.aria).toBeUndefined();
  });
});

describe('formatCadAxisThousands', () => {
  it('converts integer cents into CAD thousands for axis display only', () => {
    expect(formatCadAxisThousands(700_000)).toBe('7k');
    expect(formatCadAxisThousands(5_600)).toBe('56');
    expect(formatCadAxisThousands(1_250_000)).toBe('12.5k');
  });
});

describe('chart glass theme', () => {
  it('falls back to the Brass palette when no document theme is available', () => {
    expect(readChartPalette()).toEqual(FALLBACK_CHART_PALETTE);
  });

  it('confines iOS tooltips and follows an explicit palette', () => {
    const explicit = {
      ...FALLBACK_CHART_PALETTE,
      accent: '#6d3ee8',
      wages: '#9a5f00',
      ink: '#1c1724',
      muted: '#5c5668',
      tooltipBg: 'rgb(255 253 248 / 78%)',
    };
    const chart = option(buildCumulativeOptions(
      [{ date: '2026-09-18', netRecordedEarningsCents: 10_218 }],
      { palette: explicit },
    ));
    const tooltip = chart.tooltip as unknown as {
      confine: boolean;
      triggerOn: string;
      textStyle: { color: string };
      extraCssText: string;
    };

    expect(tooltip.confine).toBe(true);
    expect(tooltip.triggerOn).toBe('mousemove|click');
    expect(tooltip.textStyle.color).toBe('#1c1724');
    expect(tooltip.extraCssText).toContain('backdrop-filter');
    expect((chart as unknown as { textStyle: { color: string } }).textStyle.color).toBe('#1c1724');
    expect(chart.series[0]?.data).toEqual([10_218]);
    expect((chart.series[0] as { itemStyle?: { decal?: { color: string } } }).itemStyle?.decal?.color).toBe('rgba(28, 23, 36, 0.22)');
  });

  it('reads live CSS tokens so a theme switch reaches the charts', () => {
    const root = document.documentElement;
    const tokens: Record<string, string> = {
      '--chart-accent': '#dcdee1',
      '--chart-wages': '#f4bd62',
      '--chart-owed': '#75d78d',
      '--chart-received': '#60aaf3',
      '--chart-neutral': '#707274',
      '--chart-line': '#f4bd62',
      '--text': '#f4f5f6',
      '--muted': '#b8bbbe',
      '--line': '#26282a',
      '--glass-fill': 'rgb(21 22 24 / 80%)',
      '--glass-stroke': 'rgb(244 245 246 / 10%)',
    };
    Object.entries(tokens).forEach(([name, value]) => root.style.setProperty(name, value));

    expect(readChartPalette()).toEqual({
      accent: '#dcdee1',
      wages: '#f4bd62',
      owed: '#75d78d',
      received: '#60aaf3',
      neutral: '#707274',
      line: '#f4bd62',
      ink: '#f4f5f6',
      muted: '#b8bbbe',
      grid: '#26282a',
      tooltipBg: 'rgb(21 22 24 / 80%)',
      tooltipBorder: 'rgb(244 245 246 / 10%)',
    });

    Object.keys(tokens).forEach((name) => root.style.removeProperty(name));
  });

  it('colours money by role: owed green, received in its own colour, supervisor time in the accent', () => {
    const palette = FALLBACK_CHART_PALETTE;
    const colourOf = (series: unknown) => (series as { itemStyle: { color: string } }).itemStyle.color;
    const monthly = option(buildMonthlyEarningsOptions([{ month: '2026-08', grossWageCents: 1, dueBackCents: 1, cashCents: 1 }], vi.fn(), { palette }));
    expect(monthly.series.map(colourOf)).toEqual([palette.wages, palette.owed, palette.received]);

    const payouts = option(buildPayoutStatusOptions([{ date: '2026-08-01', accruedCents: 1, paidCents: 1, creditCents: 1, balanceCents: 1 }], { palette }));
    expect(payouts.series.slice(0, 2).map(colourOf)).toEqual([palette.owed, palette.received]);

    const hours = option(buildHoursByRoleOptions([{ role: 'normal', minutes: 60 }, { role: 'supervisor', minutes: 30 }], vi.fn(), { palette }));
    const bars = hours.series[0]?.data as unknown as Array<{ itemStyle: { color: string } }>;
    expect(bars.map((bar) => bar.itemStyle.color)).toEqual([palette.neutral, palette.accent]);
  });
});
