import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubResizeObserver } from '../../test/stubResizeObserver';
import { buildBestDaysOptions, buildPayoutStatusOptions, type InteractiveChartOption } from './chartOptions';
import { EChartsPanel } from './EChartsPanel';

// EChartsPanel.test.tsx mocks echarts-for-react. This file renders the real
// ECharts, which sets the chart's role and accessible name once it draws it.
describe('EChartsPanel accessible name, rendered by ECharts', () => {
  beforeEach(() => {
    stubResizeObserver();
    // jsdom has no layout and no canvas. Give the chart a size, and let
    // zrender measure text with its built-in widths instead of a canvas.
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(320);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const tableOnly = 'Use the labelled table below for exact values.';

  it.each<[string, string, () => InteractiveChartOption, string | undefined, string]>([
    [
      'a chart with data',
      'Payout status',
      () => buildPayoutStatusOptions([{ date: '2026-08-04', accruedCents: 1_250, paidCents: 0, creditCents: 0, balanceCents: 1_250 }]),
      undefined,
      `Payout status. ${tableOnly}`,
    ],
    ['an empty chart', 'Payout status', () => buildPayoutStatusOptions([]), 'No payout activity for this period.', 'Payout status. No payout activity for this period.'],
    [
      'a chart that drills down',
      'Best days',
      () => buildBestDaysOptions([{ weekday: 5, averageEarningsCents: 9_400, tipsPerHourCents: 1_100 }], vi.fn()),
      undefined,
      'Best days. Use the labelled table below for exact values and keyboard drill-down controls.',
    ],
    [
      'a chart whose option sets its own aria',
      'Payout status',
      // A deprecated show flag, a top-level description and a disabled, empty
      // label: ECharts would honour each of these, but the panel replaces them.
      // The option type forbids aria, so the cast goes through unknown.
      () => ({ aria: { show: false, description: 'Ignored.', label: { enabled: false, description: '' } } }) as unknown as InteractiveChartOption,
      undefined,
      `Payout status. ${tableOnly}`,
    ],
  ])('names %s from its title, and never labels it without a role', async (_case, title, buildOption, emptyMessage, name) => {
    // Record the container's role and label after every DOM change, from the
    // moment it mounts until ECharts has drawn the chart.
    const states: Array<{ role: string | null; label: string | null }> = [];
    const observer = new MutationObserver(() => {
      document.querySelectorAll('.analytics-chart__interactive').forEach((chart) => {
        states.push({ role: chart.getAttribute('role'), label: chart.getAttribute('aria-label') });
      });
    });
    observer.observe(document.body, { attributes: true, childList: true, subtree: true });

    try {
      render(
        <EChartsPanel emptyMessage={emptyMessage} option={buildOption()} title={title}>
          <p>Exact values</p>
        </EChartsPanel>,
      );

      const chart = await screen.findByRole('img', { name }, { timeout: 2_000 });
      expect(chart).toHaveClass('analytics-chart__interactive');
    } finally {
      observer.disconnect();
    }
    expect(states.length).toBeGreaterThan(1);
    expect(states.filter((state) => state.label !== null && state.role !== 'img')).toEqual([]);
  });
});
