import { buildBestDaysOptions, WEEKDAYS } from './chartOptions';
import { formatMoney } from '../../ui/format';
import { EChartsPanel } from './EChartsPanel';
import type { BestDayPoint } from './types';

type BestDaysChartProps = {
  points: BestDayPoint[];
  onDrillDown: (weekday: BestDayPoint['weekday']) => void;
  reducedMotion?: boolean;
};

export function BestDaysChart({ points, onDrillDown, reducedMotion }: BestDaysChartProps) {
  return (
    <EChartsPanel
      option={buildBestDaysOptions(points, onDrillDown, { reducedMotion })}
      emptyMessage={points.length === 0 ? 'No weekday earnings data for this period.' : undefined}
      title="Best days"
    >
      <div aria-label="Best days data table" className="table-scroll" role="region" tabIndex={0}>
        <table aria-label="Best days data">
          <thead><tr><th scope="col">Weekday</th><th scope="col">Average earnings</th><th scope="col">Tips per hour</th><th scope="col">Drill-down</th></tr></thead>
          <tbody>{points.map((point) => (
            <tr key={point.weekday}>
              <th scope="row">{WEEKDAYS[point.weekday]}</th>
              <td>{formatMoney(point.averageEarningsCents)}</td>
              <td>{formatMoney(point.tipsPerHourCents)}</td>
              <td><button className="table-action" onClick={() => onDrillDown(point.weekday)} type="button">Filter contributing {WEEKDAYS[point.weekday]} shifts</button></td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </EChartsPanel>
  );
}
