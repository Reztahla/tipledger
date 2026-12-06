import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getTaxYearSummary } from '../../db/reporting';
import { Glyph } from '../../ui/Icons';
import { formatDuration, formatMoney, formatLongDate, formatShortDate, formatSignedMoney } from '../../ui/format';
import { edmontonToday } from '../analytics/range';
import { downloadCsv } from './downloadCsv';
import { useCashTipsYear } from './CashTipsByYear';
import { cashTipsYearCsv } from './cashTipsYear';
import {
  buildTaxYearPack,
  taxYearOptions,
  taxYearPackCsv,
  type TaxYearPack,
  type TaxYearSummary,
} from './taxYearPack';

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

type TaxFilingPackProps = {
  householdId: string;
  /** Overrides the clock, for tests. */
  now?: Date;
};

// `null` when totals are not safe integers or fail reconciliation, so the
// section renders its error alert instead of throwing during render.
function summarizeTaxYear(summary: TaxYearSummary): TaxYearPack | null {
  try {
    return buildTaxYearPack(summary);
  } catch (error) {
    if (error instanceof RangeError) {
      return null;
    }
    throw error;
  }
}

export function TaxFilingPack({ householdId, now }: TaxFilingPackProps) {
  const currentYear = Number(edmontonToday(now).slice(0, 4));
  const [chosenYear, setChosenYear] = useState(currentYear);
  const [message, setMessage] = useState<string>();

  // Keyed under 'analytics' so shift and ledger realtime changes refresh it.
  const yearQuery = (reportYear: number) => ({
    queryKey: ['analytics', householdId, 'tax-year-summary', reportYear],
    queryFn: () => getTaxYearSummary({ householdId, year: reportYear }),
  });

  const current = useQuery(yearQuery(currentYear));
  const years = taxYearOptions(
    current.data?.firstActiveWorkDate,
    current.data?.firstLedgerDate,
    currentYear,
  );
  const year = years.includes(chosenYear) ? chosenYear : years[0] ?? currentYear;
  const report = useQuery(yearQuery(year));
  const pack = report.data ? summarizeTaxYear(report.data) : undefined;
  const cashTips = useCashTipsYear(householdId, year);
  const reportReady = report.isSuccess && report.fetchStatus === 'idle';

  function downloadCashTips(): void {
    if (!cashTips.exportSummary) return;
    downloadCsv(cashTipsYearCsv(cashTips.exportSummary), `tip-ledger-cash-tips-${year}.csv`);
    setMessage(`Cash tips CSV for ${year} downloaded to this device.`);
  }

  function download(): void {
    if (!pack || !reportReady) {
      return;
    }
    downloadCsv(taxYearPackCsv(pack), `tip-ledger-tax-pack-${year}.csv`);
    setMessage(`Tax pack CSV for ${year} downloaded to this device.`);
  }

  function printSummary(): void {
    if (pack && reportReady) window.print();
  }

  return (
    <section aria-labelledby="tax-filing-pack-heading" className="settings-section tax-filing-pack" data-print-ready={Boolean(pack && reportReady)}>
      <h2 id="tax-filing-pack-heading">Tax filing pack</h2>
      <label className="field tax-filing-pack__picker">
        <span className="field__label">Tax year</span>
        <select
          aria-label="Tax year"
          onChange={(event) => {
            setChosenYear(Number(event.target.value));
            setMessage(undefined);
          }}
          value={year}
        >
          {years.map((option) => (
            <option key={option} value={option}>{option}</option>
          ))}
        </select>
      </label>
      {report.isPending ? (
        <p role="status">{report.fetchStatus === 'paused' ? 'Shows once you’re back online.' : `Loading ${year}…`}</p>
      ) : null}
      {report.isError || pack === null ? <p role="alert">Unable to load {year}. Please refresh.</p> : null}
      {cashTips.report.isError || cashTips.summary === null ? <p role="alert">Unable to load {year} cash tips. Please refresh.</p> : null}
      {pack ? (
        <>
          {reportReady ? (
            <header className="tax-filing-pack__print-header">
              <h2>{year} tax reconciliation</h2>
              <p>Generated {formatLongDate(edmontonToday(now))}</p>
              <p>Reconcile these amounts against your T4 and pay statements before filing.</p>
              <dl>
                <div><dt>Estimated gross wages</dt><dd>{formatMoney(pack.annual.totalGrossWageCents)}</dd></div>
                <div><dt>Recorded cash tips</dt><dd>{formatMoney(pack.annual.cashTipsCents)}</dd></div>
                <div><dt>Recorded payouts received</dt><dd>{formatMoney(pack.annual.payoutsReceivedCents)}</dd></div>
              </dl>
            </header>
          ) : null}
          <div aria-label={`Annual tax summary for ${year}`} className="table-scroll" role="region" tabIndex={0}>
            <table>
              <caption className="sr-only">Annual tax summary for {year}</caption>
              <thead>
                <tr>
                  <th scope="col">Item</th>
                  <th scope="col">Amount</th>
                  <th scope="col">Hours</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Gross wages</th>
                  <td>{formatMoney(pack.annual.totalGrossWageCents)}</td>
                  <td>{formatDuration(pack.annual.totalMinutes)}</td>
                </tr>
                <tr>
                  <th scope="row">Normal wages</th>
                  <td>{formatMoney(pack.annual.normalGrossWageCents)}</td>
                  <td>{formatDuration(pack.annual.normalMinutes)}</td>
                </tr>
                <tr>
                  <th scope="row">Supervisor wages</th>
                  <td>{formatMoney(pack.annual.supervisorGrossWageCents)}</td>
                  <td>{formatDuration(pack.annual.supervisorMinutes)}</td>
                </tr>
                <tr>
                  <th scope="row">Cash tips</th>
                  <td>{formatMoney(pack.annual.cashTipsCents)}</td>
                  <td>—</td>
                </tr>
                <tr>
                  <th scope="row">Due-back earned</th>
                  <td>{formatMoney(pack.annual.dueBackAccruedCents)}</td>
                  <td>—</td>
                </tr>
                <tr>
                  <th scope="row">Payouts received</th>
                  <td>{formatMoney(pack.annual.payoutsReceivedCents)}</td>
                  <td>—</td>
                </tr>
                <tr>
                  <th scope="row">Adjustments</th>
                  <td>{formatSignedMoney(pack.annual.adjustmentsCents)}</td>
                  <td>—</td>
                </tr>
                <tr>
                  <th scope="row">Deductions</th>
                  <td>{formatMoney(pack.annual.deductionsCents)}</td>
                  <td>—</td>
                </tr>
                <tr>
                  <th scope="row">Year-end balance</th>
                  <td>{formatMoney(pack.annual.yearEndBalanceCents)}</td>
                  <td>—</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div aria-label={`Monthly tax breakdown for ${year}`} className="table-scroll" role="region" tabIndex={0}>
            <table>
              <caption className="sr-only">Monthly tax breakdown for {year}</caption>
              <thead>
                <tr>
                  <th scope="col">Month</th>
                  <th scope="col">Hours</th>
                  <th scope="col">Wages</th>
                  <th scope="col">Cash</th>
                  <th scope="col">Due-back</th>
                  <th scope="col">Payouts</th>
                  <th scope="col">Adjustments</th>
                  <th scope="col">Deductions</th>
                </tr>
              </thead>
              <tbody>
                {pack.months.map((month, index) => (
                  <tr key={month.month}>
                    <th scope="row">{MONTH_NAMES[index]}</th>
                    <td>{formatDuration(month.totalMinutes)}</td>
                    <td>{formatMoney(month.totalGrossWageCents)}</td>
                    <td>{formatMoney(month.cashTipsCents)}</td>
                    <td>{formatMoney(month.dueBackAccruedCents)}</td>
                    <td>{formatMoney(month.payoutsReceivedCents)}</td>
                    <td>{formatSignedMoney(month.adjustmentsCents)}</td>
                    <td>{formatMoney(month.deductionsCents)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">{year} total</th>
                  <td>{formatDuration(pack.annual.totalMinutes)}</td>
                  <td>{formatMoney(pack.annual.totalGrossWageCents)}</td>
                  <td>{formatMoney(pack.annual.cashTipsCents)}</td>
                  <td>{formatMoney(pack.annual.dueBackAccruedCents)}</td>
                  <td>{formatMoney(pack.annual.payoutsReceivedCents)}</td>
                  <td>{formatSignedMoney(pack.annual.adjustmentsCents)}</td>
                  <td>{formatMoney(pack.annual.deductionsCents)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
          {pack.payoutEvents.length > 0 ? (
            <div aria-label={`Payouts and adjustments in ${year}`} className="table-scroll" role="region" tabIndex={0}>
              <table>
                <caption className="sr-only">Payouts and adjustments in {year}</caption>
                <thead>
                  <tr>
                    <th scope="col">Date</th>
                    <th scope="col">Type</th>
                    <th scope="col">Amount</th>
                    <th scope="col">Note</th>
                  </tr>
                </thead>
                <tbody>
                  {pack.payoutEvents.map((event, index) => (
                    <tr key={`${event.effectiveOn}-${event.kind}-${index}`}>
                      <th scope="row">{formatShortDate(event.effectiveOn)}</th>
                      <td>{event.kind === 'payout' ? 'Payout' : 'Adjustment'}</td>
                      <td>{event.kind === 'payout' ? formatMoney(event.amountCents) : formatSignedMoney(event.amountCents)}</td>
                      <td>{event.note ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          <div className="tax-filing-pack__actions">
            <button className="button-secondary" disabled={!cashTips.exportSummary} onClick={downloadCashTips} type="button">
              <Glyph name="download" size={18} />
              Download {year} cash tips CSV
            </button>
            <button className="button-secondary" disabled={!reportReady} onClick={download} type="button">
              <Glyph name="download" size={18} />
              Download {year} tax pack CSV
            </button>
            <button className="button-secondary" disabled={!reportReady} onClick={printSummary} type="button">
              <Glyph name="printer" size={18} />
              Print {year} summary
            </button>
          </div>
        </>
      ) : null}
      {message ? <p role="status">{message}</p> : null}
    </section>
  );
}
