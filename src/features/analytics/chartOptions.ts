import type { EChartsOption } from 'echarts';
import { formatMoney, formatShortDate } from '../../ui/format';
import type {
  BestDayPoint,
  CumulativeEarningsPoint,
  MonthlyEarningsPoint,
  PayoutStatusPoint,
  RoleHoursPoint,
} from './types';

/** Series colours by role; see the role notes in src/styles/tokens.css. */
export type ChartPalette = {
  accent: string;
  wages: string;
  owed: string;
  received: string;
  neutral: string;
  /** Secondary line series drawn over accent bars. */
  line: string;
  ink: string;
  muted: string;
  grid: string;
  tooltipBg: string;
  tooltipBorder: string;
};

export type ChartBuildOptions = {
  reducedMotion?: boolean;
  palette?: ChartPalette;
};

/** EChartsPanel sets the chart's aria option itself, so builders leave it out. */
export type InteractiveChartOption = EChartsOption & {
  aria?: never;
  onDrillDown?: (value: string | number) => void;
};

/** Brass, the default theme, for renders without a document (tests, SSR). */
export const FALLBACK_CHART_PALETTE: ChartPalette = {
  accent: '#deb86b',
  wages: '#e6d3a4',
  owed: '#91d49a',
  received: '#82b8df',
  neutral: '#78746e',
  line: '#f4f0e7',
  ink: '#f4f0e7',
  muted: '#beb8af',
  grid: '#292724',
  tooltipBg: 'rgb(22 21 18 / 80%)',
  tooltipBorder: 'rgb(244 240 231 / 10%)',
};

const CHART_FONT = "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Helvetica Neue', sans-serif";

export function readChartPalette(): ChartPalette {
  if (typeof document === 'undefined') {
    return FALLBACK_CHART_PALETTE;
  }

  const styles = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback;

  return {
    accent: token('--chart-accent', FALLBACK_CHART_PALETTE.accent),
    wages: token('--chart-wages', FALLBACK_CHART_PALETTE.wages),
    owed: token('--chart-owed', FALLBACK_CHART_PALETTE.owed),
    received: token('--chart-received', FALLBACK_CHART_PALETTE.received),
    neutral: token('--chart-neutral', FALLBACK_CHART_PALETTE.neutral),
    line: token('--chart-line', FALLBACK_CHART_PALETTE.line),
    ink: token('--text', FALLBACK_CHART_PALETTE.ink),
    muted: token('--muted', FALLBACK_CHART_PALETTE.muted),
    grid: token('--line', FALLBACK_CHART_PALETTE.grid),
    tooltipBg: token('--glass-fill', FALLBACK_CHART_PALETTE.tooltipBg),
    tooltipBorder: token('--glass-stroke', FALLBACK_CHART_PALETTE.tooltipBorder),
  };
}

function paletteOf(options: ChartBuildOptions): ChartPalette {
  return options.palette ?? readChartPalette();
}

function colorWithAlpha(color: string, alpha: number): string {
  const hex = /^#([\da-f]{6})$/i.exec(color.trim());
  if (hex) {
    const value = Number.parseInt(hex[1], 16);
    return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
  }

  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*[\d.]+%?)?\s*\)$/i.exec(color.trim());
  if (rgb) {
    return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;
  }

  return color;
}

/*
 * Pattern fills keep series distinguishable without colour. ECharts expects
 * `dashArrayY` to be a flat number array; a nested array renders a NaN-height
 * SVG pattern and silently drops the fill.
 */
function hatchDecals(palette: ChartPalette) {
  return {
    accent: { symbol: 'rect', symbolSize: 1, color: colorWithAlpha(palette.ink, 0.22), dashArrayX: [1, 0], dashArrayY: [2, 4], rotation: Math.PI / 4, maxTileWidth: 14, maxTileHeight: 14 },
    wages: { symbol: 'circle', symbolSize: 0.7, color: colorWithAlpha(palette.ink, 0.22), dashArrayX: [4, 3], dashArrayY: [4, 3], rotation: 0, maxTileWidth: 12, maxTileHeight: 12 },
    owed: { symbol: 'rect', symbolSize: 1, color: colorWithAlpha(palette.ink, 0.2), dashArrayX: [1, 0], dashArrayY: [1, 4], rotation: 0, maxTileWidth: 12, maxTileHeight: 12 },
    received: { symbol: 'triangle', symbolSize: 0.8, color: colorWithAlpha(palette.ink, 0.22), dashArrayX: [5, 3], dashArrayY: [5, 3], rotation: 0, maxTileWidth: 16, maxTileHeight: 16 },
    receivedCross: { symbol: 'rect', symbolSize: 1, color: colorWithAlpha(palette.ink, 0.24), dashArrayX: [1, 0], dashArrayY: [1, 3], rotation: -Math.PI / 4, maxTileWidth: 12, maxTileHeight: 12 },
    neutral: { symbol: 'rect', symbolSize: 0.5, color: colorWithAlpha(palette.ink, 0.2), dashArrayX: [3, 3], dashArrayY: [3, 3], rotation: 0, maxTileWidth: 12, maxTileHeight: 12 },
  } as const;
}

function chartTheme(options: ChartBuildOptions) {
  const palette = paletteOf(options);
  return { palette, decals: hatchDecals(palette) };
}

const WEEKDAYS: Record<BestDayPoint['weekday'], string> = {
  1: 'Monday',
  2: 'Tuesday',
  3: 'Wednesday',
  4: 'Thursday',
  5: 'Friday',
  6: 'Saturday',
  7: 'Sunday',
};

/** Display-only CAD thousands for chart axes. Series data remains integer cents. */
export function formatCadAxisThousands(cents: number): string {
  const dollars = cents / 100;
  const absDollars = Math.abs(dollars);
  if (absDollars >= 1000) {
    const thousands = dollars / 1000;
    const rounded = Math.round(thousands * 10) / 10;
    const label = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
    return `${label}k`;
  }
  return String(Math.round(dollars));
}

/** `2026-09` → `Sep ’26` (axis display only; drill-down keeps the YYYY-MM value). */
function formatMonthAxis(month: string): string {
  const [year, monthNumber] = month.split('-');
  return /^\d{4}$/.test(year) && /^\d{2}$/.test(monthNumber)
    ? `${formatShortDate(`${year}-${monthNumber}-01`).split(' ')[0]} ’${year.slice(2)}`
    : month;
}

function axisText(palette: ChartPalette): Record<string, unknown> {
  return { color: palette.muted, fontFamily: CHART_FONT, fontSize: 11, hideOverlap: true };
}

function valueAxis(palette: ChartPalette, formatter: (value: number) => string): Record<string, unknown> {
  return {
    type: 'value',
    axisLabel: { ...axisText(palette), formatter },
    splitLine: { lineStyle: { color: palette.grid, type: [3, 4] } },
  };
}

function moneyYAxis(palette: ChartPalette): Record<string, unknown> {
  return valueAxis(palette, formatCadAxisThousands);
}

/**
 * A minutes axis whose ticks land on whole hours (1, 2, 5, 10, 20, 50… hours
 * apart), so every label is exact and no two ticks share one.
 */
export function hoursAxis(palette: ChartPalette, minutes: number[]): Record<string, unknown> {
  const maxHours = Math.max(0, ...minutes) / 60;
  const steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000];
  const stepHours = steps.find((step) => maxHours / step <= 5) ?? Math.ceil(maxHours / 5);
  const interval = stepHours * 60;
  return {
    ...valueAxis(palette, (value) => `${value / 60}h`),
    min: 0,
    max: Math.max(interval, Math.ceil(Math.max(0, ...minutes) / interval) * interval),
    interval,
  };
}

function mobileLabelMedia(seriesCount: number): Array<{
  query: { maxWidth: number };
  option: { series: Array<{ label: { show: boolean } }> };
}> {
  return [{
    query: { maxWidth: 480 },
    option: { series: Array.from({ length: seriesCount }, () => ({ label: { show: false } })) },
  }];
}

function compactLegend(data: string[], palette: ChartPalette, wrap = false): Record<string, unknown> {
  return {
    data,
    type: wrap ? 'plain' : 'scroll',
    top: 0,
    left: 0,
    right: 24,
    icon: 'roundRect',
    itemGap: 14,
    itemWidth: 10,
    itemHeight: 10,
    pageIconColor: palette.muted,
    pageTextStyle: { color: palette.muted },
    textStyle: { color: palette.muted, fontFamily: CHART_FONT, fontSize: 11 },
  };
}

function glassTooltip(
  palette: ChartPalette,
  formatter: (value: unknown) => string,
  pointer: 'shadow' | 'line' = 'shadow',
): Record<string, unknown> {
  return {
    trigger: 'axis',
    triggerOn: 'mousemove|click',
    confine: true,
    backgroundColor: palette.tooltipBg,
    borderColor: palette.tooltipBorder,
    borderWidth: 1,
    padding: [8, 12],
    axisPointer: pointer === 'shadow'
      ? { type: 'shadow', shadowStyle: { color: colorWithAlpha(palette.accent, 0.1) } }
      : { type: 'line', lineStyle: { color: palette.muted, type: [3, 3] } },
    extraCssText: 'backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);border-radius:14px;box-shadow:0 0.75rem 2rem rgb(0 0 0 / 32%);',
    textStyle: { color: palette.ink, fontFamily: CHART_FONT, fontSize: 12 },
    formatter,
  };
}

function formatMinutes(minutes: number): string {
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

function normalizeRows(value: unknown): Array<{ seriesName: string; value: number }> {
  const rows = Array.isArray(value) ? value : [value];
  return rows.flatMap((row) => {
    if (typeof row !== 'object' || row === null) {
      return [];
    }
    const candidate = row as { seriesName?: unknown; value?: unknown };
    return typeof candidate.value === 'number' && Number.isSafeInteger(candidate.value)
      ? [{ seriesName: typeof candidate.seriesName === 'string' ? candidate.seriesName : 'Value', value: candidate.value }]
      : [];
  });
}

function moneyTooltip(value: unknown): string {
  const rows = normalizeRows(value);
  return rows.length === 0
    ? 'No value'
    : rows.map((row) => `${row.seriesName}: ${formatMoney(row.value)}`).join('<br/>');
}

function hoursTooltip(value: unknown): string {
  const rows = Array.isArray(value) ? value : [value];
  const labels = ['Normal', 'Supervisor'];
  const rendered = rows.flatMap((row) => {
    if (typeof row !== 'object' || row === null) {
      return [];
    }
    const candidate = row as {
      axisValue?: unknown;
      dataIndex?: unknown;
      seriesName?: unknown;
      value?: unknown;
    };
    if (typeof candidate.value !== 'number' || !Number.isSafeInteger(candidate.value)) {
      return [];
    }
    const label = typeof candidate.axisValue === 'string'
      ? candidate.axisValue
      : typeof candidate.dataIndex === 'number' && Number.isInteger(candidate.dataIndex)
        ? labels[candidate.dataIndex] ?? 'Hours worked'
        : typeof candidate.seriesName === 'string' ? candidate.seriesName : 'Hours worked';
    return [`${label}: ${formatMinutes(candidate.value)}`];
  });
  return rendered.join('<br/>') || 'No value';
}

function moneyLabel(palette: ChartPalette): Record<string, unknown> {
  return {
    show: true,
    formatter: ({ value }: { value: number }) => formatMoney(value),
    color: palette.ink,
    fontFamily: CHART_FONT,
    fontSize: 11,
  };
}

function sharedOptions(
  options: ChartBuildOptions,
  palette: ChartPalette,
): Record<string, unknown> {
  return {
    animation: !options.reducedMotion,
    animationDuration: 420,
    animationEasing: 'cubicOut',
    backgroundColor: 'transparent',
    textStyle: { color: palette.ink, fontFamily: CHART_FONT },
    legend: { top: 0, textStyle: { color: palette.muted } },
    toolbox: { show: false },
    grid: { left: 4, right: 8, top: 44, bottom: 8, containLabel: true },
    xAxis: {
      type: 'category',
      axisLabel: axisText(palette),
      axisLine: { lineStyle: { color: palette.grid } },
      axisTick: { show: false },
    },
    yAxis: {
      type: 'value',
      axisLabel: axisText(palette),
      splitLine: { lineStyle: { color: palette.grid, type: [3, 4] } },
    },
  };
}

function sortedBy<T>(points: readonly T[], key: (point: T) => string | number): T[] {
  return [...points].sort((left, right) => String(key(left)).localeCompare(String(key(right))));
}

const BAR_RADIUS = [5, 5, 2, 2];
const STACK_RADIUS = 3;

export function buildMonthlyEarningsOptions(
  points: MonthlyEarningsPoint[],
  onDrillDown: (month: string) => void,
  options: ChartBuildOptions = {},
): InteractiveChartOption {
  const { palette, decals } = chartTheme(options);
  const ordered = sortedBy(points, (point) => point.month);
  const shared = sharedOptions(options, palette);
  const stackBar = { type: 'bar', stack: 'earnings', barMaxWidth: 40 };
  return {
    ...shared,
    media: mobileLabelMedia(3),
    legend: compactLegend(['Wages', 'Due-back tips', 'Cash kept'], palette),
    yAxis: moneyYAxis(palette),
    xAxis: {
      ...(shared.xAxis as object),
      data: ordered.map((point) => point.month),
      axisLabel: { ...axisText(palette), formatter: formatMonthAxis },
    },
    tooltip: glassTooltip(palette, moneyTooltip),
    series: [
      { name: 'Wages', ...stackBar, data: ordered.map((point) => point.grossWageCents), itemStyle: { color: palette.wages, decal: decals.wages, borderRadius: STACK_RADIUS }, label: moneyLabel(palette) },
      { name: 'Due-back tips', ...stackBar, data: ordered.map((point) => point.dueBackCents), itemStyle: { color: palette.owed, decal: decals.owed, borderRadius: STACK_RADIUS }, label: moneyLabel(palette) },
      { name: 'Cash kept', ...stackBar, data: ordered.map((point) => point.cashCents), itemStyle: { color: palette.received, decal: decals.received, borderRadius: STACK_RADIUS }, label: moneyLabel(palette) },
    ],
    onDrillDown: (value) => {
      if (typeof value === 'string' && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(value)) {
        onDrillDown(value);
      }
    },
  } as InteractiveChartOption;
}

export function buildHoursByRoleOptions(
  points: RoleHoursPoint[],
  onDrillDown: (role: RoleHoursPoint['role']) => void,
  options: ChartBuildOptions = {},
): InteractiveChartOption {
  const { palette, decals } = chartTheme(options);
  const minutesByRole = new Map(points.map((point) => [point.role, point.minutes]));
  const roles: RoleHoursPoint['role'][] = ['normal', 'supervisor'];
  const labels = ['Normal', 'Supervisor'];
  const shared = sharedOptions(options, palette);
  return {
    ...shared,
    media: mobileLabelMedia(1),
    legend: compactLegend(['Hours worked'], palette),
    yAxis: hoursAxis(palette, points.map((point) => point.minutes)),
    xAxis: { ...(shared.xAxis as object), data: labels },
    tooltip: glassTooltip(palette, hoursTooltip),
    series: [{
      name: 'Hours worked',
      type: 'bar',
      barMaxWidth: 56,
      // Each bar sets its own role colour; the series colour only feeds the legend key.
      itemStyle: { color: palette.muted },
      data: roles.map((role) => ({
        value: minutesByRole.get(role) ?? 0,
        itemStyle: {
          // Normal time stays neutral and supervisor time takes the accent, as on the role tags.
          color: role === 'normal' ? palette.neutral : palette.accent,
          decal: role === 'normal' ? decals.neutral : decals.accent,
          borderRadius: BAR_RADIUS,
        },
      })),
      label: { ...moneyLabel(palette), formatter: ({ value }: { value: number }) => formatMinutes(value) },
    }],
    onDrillDown: (value) => {
      const role = String(value).toLowerCase();
      if (role === 'normal' || role === 'supervisor') {
        onDrillDown(role);
      }
    },
  } as InteractiveChartOption;
}

export function buildCumulativeOptions(
  points: CumulativeEarningsPoint[],
  options: ChartBuildOptions = {},
): InteractiveChartOption {
  const { palette, decals } = chartTheme(options);
  const ordered = sortedBy(points, (point) => point.date);
  const shared = sharedOptions(options, palette);
  return {
    ...shared,
    media: mobileLabelMedia(1),
    legend: compactLegend(['Net recorded earnings'], palette),
    yAxis: moneyYAxis(palette),
    xAxis: {
      ...(shared.xAxis as object),
      boundaryGap: false,
      data: ordered.map((point) => point.date),
      axisLabel: { ...axisText(palette), formatter: formatShortDate },
    },
    tooltip: glassTooltip(palette, moneyTooltip, 'line'),
    series: [{
      name: 'Net recorded earnings',
      type: 'line',
      smooth: false,
      data: ordered.map((point) => point.netRecordedEarningsCents),
      symbol: 'diamond',
      symbolSize: 7,
      showSymbol: ordered.length <= 31,
      lineStyle: { color: palette.accent, width: 2.5 },
      itemStyle: { color: palette.accent, decal: decals.accent },
      areaStyle: {
        color: {
          type: 'linear',
          x: 0,
          y: 0,
          x2: 0,
          y2: 1,
          colorStops: [
            { offset: 0, color: colorWithAlpha(palette.accent, 0.32) },
            { offset: 1, color: colorWithAlpha(palette.accent, 0) },
          ],
        },
      },
      label: moneyLabel(palette),
    }],
  } as InteractiveChartOption;
}

export function buildBestDaysOptions(
  points: BestDayPoint[],
  onDrillDown: (weekday: BestDayPoint['weekday']) => void,
  options: ChartBuildOptions = {},
): InteractiveChartOption {
  const { palette, decals } = chartTheme(options);
  const ordered = sortedBy(points, (point) => point.weekday);
  const labels = ordered.map((point) => WEEKDAYS[point.weekday]);
  const shared = sharedOptions(options, palette);
  return {
    ...shared,
    media: mobileLabelMedia(2),
    legend: compactLegend(['Average earnings', 'Tips per hour'], palette),
    yAxis: moneyYAxis(palette),
    xAxis: {
      ...(shared.xAxis as object),
      data: labels,
      axisLabel: { ...axisText(palette), formatter: (weekday: string) => weekday.slice(0, 3) },
    },
    tooltip: glassTooltip(palette, moneyTooltip),
    series: [
      { name: 'Average earnings', type: 'bar', barMaxWidth: 32, data: ordered.map((point) => point.averageEarningsCents), itemStyle: { color: palette.accent, decal: decals.accent, borderRadius: BAR_RADIUS }, label: moneyLabel(palette) },
      { name: 'Tips per hour', type: 'line', smooth: false, data: ordered.map((point) => point.tipsPerHourCents), symbol: 'triangle', symbolSize: 9, lineStyle: { color: palette.line, width: 2.5 }, itemStyle: { color: palette.line }, label: moneyLabel(palette) },
    ],
    onDrillDown: (value) => {
      if (typeof value === 'number' && value >= 1 && value <= 7 && Number.isInteger(value)) {
        onDrillDown(value as BestDayPoint['weekday']);
        return;
      }
      const index = labels.indexOf(String(value));
      const weekday = ordered[index]?.weekday;
      if (weekday) {
        onDrillDown(weekday);
      }
    },
  } as InteractiveChartOption;
}

export function buildPayoutStatusOptions(
  points: PayoutStatusPoint[],
  options: ChartBuildOptions = {},
): InteractiveChartOption {
  const { palette, decals } = chartTheme(options);
  const ordered = sortedBy(points, (point) => point.date);
  const shared = sharedOptions(options, palette);
  const bar = { type: 'bar', barMaxWidth: 18, barGap: '20%' };
  return {
    ...shared,
    media: mobileLabelMedia(4),
    legend: compactLegend(['Due-back accrued', 'Payouts received', 'Credits', 'Ledger balance'], palette, true),
    grid: { ...(shared.grid as object), top: 64 },
    yAxis: moneyYAxis(palette),
    xAxis: {
      ...(shared.xAxis as object),
      data: ordered.map((point) => point.date),
      axisLabel: { ...axisText(palette), formatter: formatShortDate },
    },
    tooltip: glassTooltip(palette, moneyTooltip),
    series: [
      { name: 'Due-back accrued', ...bar, data: ordered.map((point) => point.accruedCents), itemStyle: { color: palette.owed, decal: decals.owed, borderRadius: BAR_RADIUS }, label: moneyLabel(palette) },
      { name: 'Payouts received', ...bar, data: ordered.map((point) => point.paidCents), itemStyle: { color: palette.received, decal: decals.received, borderRadius: BAR_RADIUS }, label: moneyLabel(palette) },
      { name: 'Credits', ...bar, data: ordered.map((point) => point.creditCents), itemStyle: { color: colorWithAlpha(palette.received, 0.55), decal: decals.receivedCross, borderRadius: BAR_RADIUS }, label: moneyLabel(palette) },
      { name: 'Ledger balance', type: 'line', smooth: false, data: ordered.map((point) => point.balanceCents), symbol: 'diamond', symbolSize: 7, lineStyle: { color: palette.ink, width: 2.5 }, itemStyle: { color: palette.ink }, label: moneyLabel(palette) },
    ],
  } as InteractiveChartOption;
}

export { WEEKDAYS };
