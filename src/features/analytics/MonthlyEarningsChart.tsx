import { buildMonthlyEarningsOptions } from './chartOptions';
import { formatMoney } from '../../ui/format';
import { EChartsPanel } from './EChartsPanel';
import type { MonthlyEarningsPoint } from './types';

type MonthlyEarningsChartProps = {
  points: MonthlyEarningsPoint[];
  onDrillDown: (month: string) => void;
  reducedMotion?: boolean;
};

function monthLabel(month: string): string {
  const [year, monthNumber] = month.split('-').map(Number);
  return new Intl.DateTimeFormat('en-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(Date.UTC(year, monthNumber - 1, 1)));
}

export function MonthlyEarningsChart({ points, onDrillDown, reducedMotion }: MonthlyEarningsChartProps) {
  return (
    <EChartsPanel
      option={buildMonthlyEarningsOptions(points, onDrillDown, { reducedMotion })}
      emptyMessage={points.length === 0 ? 'No monthly earnings data for this period.' : undefined}
      title="Monthly earnings mix"
    >
      <div aria-label="Monthly earnings data table" className="table-scroll" role="region" tabIndex={0}>
        <table aria-label="Monthly earnings data">
          <thead><tr><th scope="col">Month</th><th scope="col">Wages</th><th scope="col">Due-back tips</th><th scope="col">Cash kept</th><th scope="col">Drill-down</th></tr></thead>
          <tbody>
            {points.map((point) => (
              <tr key={point.month}>
                <th scope="row">{monthLabel(point.month)}</th>
                <td>{formatMoney(point.grossWageCents)}</td>
                <td>{formatMoney(point.dueBackCents)}</td>
                <td>{formatMoney(point.cashCents)}</td>
                <td><button className="table-action" onClick={() => onDrillDown(point.month)} type="button">View {monthLabel(point.month)} shifts</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </EChartsPanel>
  );
}
