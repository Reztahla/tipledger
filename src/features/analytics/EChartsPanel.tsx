import { Component, Suspense, lazy, useEffect, useState, type ReactNode } from 'react';
import type { EChartsOption } from 'echarts';
import type { InteractiveChartOption } from './chartOptions';

const LazyReactECharts = lazy(async () => {
  const module = await import('echarts-for-react');
  return { default: module.default };
});

type ChartErrorBoundaryProps = { children: ReactNode; fallback: ReactNode };
type ChartErrorBoundaryState = { failed: boolean };

class ChartErrorBoundary extends Component<ChartErrorBoundaryProps, ChartErrorBoundaryState> {
  state: ChartErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): ChartErrorBoundaryState {
    return { failed: true };
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function useReducedMotion(): boolean {
  const [reducedMotion, setReducedMotion] = useState(false);

  useEffect(() => {
    const query = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (!query) {
      return undefined;
    }
    const update = () => setReducedMotion(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  return reducedMotion;
}

function eventValue(event: unknown): string | number | undefined {
  if (typeof event !== 'object' || event === null) {
    return undefined;
  }
  const candidate = event as { name?: unknown; value?: unknown; data?: { name?: unknown; value?: unknown } };
  if (typeof candidate.name === 'string' || typeof candidate.name === 'number') {
    return candidate.name;
  }
  if (typeof candidate.data?.name === 'string' || typeof candidate.data?.name === 'number') {
    return candidate.data.name;
  }
  if (typeof candidate.value === 'string' || typeof candidate.value === 'number') {
    return candidate.value;
  }
  return typeof candidate.data?.value === 'string' || typeof candidate.data?.value === 'number'
    ? candidate.data.value
    : undefined;
}

const ARIA_TABLE_HINT = 'Use the labelled table below for exact values.';
const ARIA_DRILL_DOWN_HINT = 'Use the labelled table below for exact values and keyboard drill-down controls.';

// The chart's accessible name. Once ECharts draws the chart, it sets role="img"
// and this description as the container's aria-label. The panel builds the whole
// top-level aria option, replacing any an option sets, so every chart gets a name
// that leads with its heading; builders keep aria out of their media overrides
// too. It says when the chart is empty; otherwise it points to the table, and to
// the table's drill-down buttons on a chart that drills down.
function chartAria(title: string, emptyMessage: string | undefined, drillsDown: boolean): EChartsOption['aria'] {
  const summary = emptyMessage || (drillsDown ? ARIA_DRILL_DOWN_HINT : ARIA_TABLE_HINT);
  return { enabled: true, label: { enabled: true, description: `${title}. ${summary}` } };
}

type EChartsPanelProps = {
  title: string;
  option: InteractiveChartOption;
  /** Set when the chart has no data: shown in place of the table, and read as part of the chart's name. */
  emptyMessage?: string;
  children: ReactNode;
};

export function EChartsPanel({ title, option, emptyMessage, children }: EChartsPanelProps) {
  const reducedMotion = useReducedMotion();
  const supportsInteractiveChart = typeof ResizeObserver !== 'undefined';
  const { onDrillDown, ...echartsOption } = option;
  const fallback = (
    <p className="chart-loading" role="status">
      {emptyMessage ? 'Interactive chart unavailable.' : 'Interactive chart unavailable; use the labelled data table below.'}
    </p>
  );

  return (
    <section aria-labelledby={`${title.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-')}-heading`} className="card analytics-chart">
      <div className="analytics-chart__header">
        <h2 id={`${title.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-')}-heading`}>{title}</h2>
      </div>
      {supportsInteractiveChart ? (
        <ChartErrorBoundary fallback={fallback}>
          <Suspense fallback={<p className="chart-loading" role="status">Loading interactive chart…</p>}>
            <LazyReactECharts
              // ECharts sets the role and label (see chartAria) when it draws the
              // chart. A label set here would sit on a div with no role until then.
              className="analytics-chart__interactive"
              notMerge
              onEvents={{
                click: (event: unknown) => {
                  const value = eventValue(event);
                  if (value !== undefined) {
                    onDrillDown?.(value);
                  }
                },
              }}
              option={{ ...echartsOption, animation: reducedMotion ? false : echartsOption.animation, aria: chartAria(title, emptyMessage, onDrillDown !== undefined) }}
              opts={{ renderer: 'svg' }}
              style={{ height: '20rem', maxWidth: '100%', minWidth: 0, width: '100%' }}
            />
          </Suspense>
        </ChartErrorBoundary>
      ) : fallback}
      {emptyMessage ? <p>{emptyMessage}</p> : children}
    </section>
  );
}
