import { buildHoursByRoleOptions } from './chartOptions';
import { EChartsPanel } from './EChartsPanel';
import type { RoleHoursPoint } from './types';

type HoursByRoleChartProps = {
  points: RoleHoursPoint[];
  onDrillDown: (role: RoleHoursPoint['role']) => void;
  reducedMotion?: boolean;
};

function formatMinutes(minutes: number): string {
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

export function HoursByRoleChart({ points, onDrillDown, reducedMotion }: HoursByRoleChartProps) {
  return (
    <EChartsPanel
      option={buildHoursByRoleOptions(points, onDrillDown, { reducedMotion })}
      title="Hours by role"
    >
      <div aria-label="Hours by role data table" className="table-scroll" role="region" tabIndex={0}>
        <table aria-label="Hours by role data" className="table-compact">
          <thead><tr><th scope="col">Role</th><th scope="col">Hours worked</th><th scope="col">Drill-down</th></tr></thead>
          <tbody>
            {points.map((point) => (
              <tr key={point.role}>
                <th scope="row">{point.role === 'normal' ? 'Normal' : 'Supervisor'}</th>
                <td>{formatMinutes(point.minutes)}</td>
                <td><button className="table-action" onClick={() => onDrillDown(point.role)} type="button">View {point.role} shifts</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </EChartsPanel>
  );
}
