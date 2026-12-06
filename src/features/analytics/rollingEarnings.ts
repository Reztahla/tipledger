import type { RollingEarningsPoint } from './types';

export const CHART_WIDTH = 640;
export const CHART_HEIGHT = 220;
const TOP_PADDING = 16;
const BOTTOM_PADDING = 12;
const MIN_BAR_HEIGHT = 4;

/**
 * Points sit at the centre of equal-width columns (matching the exact-value
 * strip beneath the chart), so a pointer selects the column it is over.
 */
export function nearestPointIndex(clientX: number, left: number, width: number, count: number): number {
  if (count <= 1 || width <= 0) {
    return 0;
  }
  const ratio = Math.min(1, Math.max(0, (clientX - left) / width));
  return Math.min(count - 1, Math.floor(ratio * count));
}

export type Bar = { x: number; y: number; width: number; height: number };

/** One bar per work day, centred in equal columns that line up with the value strip. */
export function chartBars(points: RollingEarningsPoint[]): { bars: Bar[]; zeroY: number } {
  const values = points.map((point) => point.netRecordedEarningsCents);
  const minimum = Math.min(0, ...values);
  // With nothing above zero the zero line sits at the bottom, not the top.
  const maximum = Math.max(0, ...values) || (minimum < 0 ? 0 : 1);
  const span = maximum - minimum;
  const plotHeight = CHART_HEIGHT - TOP_PADDING - BOTTOM_PADDING;
  const yFor = (value: number) => TOP_PADDING + ((maximum - value) / span) * plotHeight;
  const zeroY = yFor(0);
  const column = CHART_WIDTH / points.length;
  const width = Math.min(72, column * 0.58);

  const bars = values.map((value, index) => {
    const valueY = yFor(value);
    const height = Math.max(MIN_BAR_HEIGHT, Math.abs(zeroY - valueY));
    const y = value >= 0 ? Math.min(valueY, zeroY - MIN_BAR_HEIGHT) : zeroY;
    return { x: (index + 0.5) * column - width / 2, y, width, height };
  });
  return { bars, zeroY };
}
