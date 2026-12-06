import { buildCumulativeOptions } from './chartOptions';
import { formatMediumDate, formatMoney } from '../../ui/format';
import { EChartsPanel } from './EChartsPanel';
import type { CumulativeEarningsPoint } from './types';

type CumulativeEarningsChartProps = { points: CumulativeEarningsPoint[]; reducedMotion?: boolean };

export function CumulativeEarningsChart({ points, reducedMotion }: CumulativeEarningsChartProps) {
  return (
    <EChartsPanel
      option={buildCumulativeOptions(points, { reducedMotion })}
      emptyMessage={points.length === 0 ? 'No cumulative earnings data for this period.' : undefined}
      title="Cumulative earnings"
    >
      <div aria-label="Cumulative earnings data table" className="table-scroll" role="region" tabIndex={0}>
        <table aria-label="Cumulative earnings data" className="table-compact">
          <thead><tr><th scope="col">Work date</th><th scope="col">Cumulative net recorded earnings</th></tr></thead>
          <tbody>{points.map((point) => <tr key={point.date}><th scope="row">{formatMediumDate(point.date)}</th><td>{formatMoney(point.netRecordedEarningsCents)}</td></tr>)}</tbody>
        </table>
      </div>
    </EChartsPanel>
  );
}
