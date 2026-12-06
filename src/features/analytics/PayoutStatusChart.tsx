import { buildPayoutStatusOptions } from './chartOptions';
import { formatMediumDate, formatMoney } from '../../ui/format';
import { EChartsPanel } from './EChartsPanel';
import type { PayoutStatusPoint } from './types';

type PayoutStatusChartProps = { points: PayoutStatusPoint[]; reducedMotion?: boolean };

export function PayoutStatusChart({ points, reducedMotion }: PayoutStatusChartProps) {
  return (
    <EChartsPanel
      option={buildPayoutStatusOptions(points, { reducedMotion })}
      emptyMessage={points.length === 0 ? 'No payout activity for this period.' : undefined}
      title="Payout status"
    >
      <div aria-label="Payout status data table" className="table-scroll" role="region" tabIndex={0}>
        <table aria-label="Payout status data">
          <thead><tr><th scope="col">Effective date</th><th scope="col">Due-back accrued</th><th scope="col">Payouts received</th><th scope="col">Credits</th><th scope="col">Ledger balance</th></tr></thead>
          <tbody>{points.map((point) => (
            <tr key={point.date}>
              <th scope="row">{formatMediumDate(point.date)}</th>
              <td>{formatMoney(point.accruedCents)}</td>
              <td>{formatMoney(point.paidCents)}</td>
              <td>{formatMoney(point.creditCents)}</td>
              <td>{formatMoney(point.balanceCents)}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </EChartsPanel>
  );
}
