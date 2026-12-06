import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getAnalyticsReport } from '../../db/reporting';
import { Glyph } from '../../ui/Icons';
import { formatMoney } from '../../ui/format';
import { edmontonToday } from '../analytics/range';
import type { MonthlyEarningsPoint } from '../analytics/types';
import {
  buildCashTipsYear,
  calendarYearRange,
  cashTipsYearCsv,
  cashTipsYearOptions,
  type CashTipsYear,
} from './cashTipsYear';
import { downloadCsv } from './downloadCsv';

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

type CashTipsByYearProps = {
  householdId: string;
  /** Overrides the clock, for tests. */
  now?: Date;
};

// `null` when the totals aren't safe integer cents, so the section shows its
// error alert instead of throwing during render.
function summarizeYear(year: number, monthly: readonly MonthlyEarningsPoint[]): CashTipsYear | null {
  try {
    return buildCashTipsYear(year, monthly);
  } catch (error) {
    if (error instanceof RangeError) {
      return null;
    }
    throw error;
  }
}

// Read-only. It reuses the analytics report over the calendar year, so it
// counts active shifts by Edmonton work date and never touches the ledger.
// eslint-disable-next-line react-refresh/only-export-components
export function useCashTipsYear(householdId: string, year: number) {
  const report = useQuery(cashTipsYearQuery(householdId, year));
  const summary = report.data ? summarizeYear(year, report.data.monthlyEarnings) : undefined;
  const exportSummary = report.isSuccess && report.fetchStatus === 'idle' ? summary : undefined;
  return { report, summary, exportSummary };
}

function cashTipsYearQuery(householdId: string, year: number) {
  return {
    queryKey: ['analytics', householdId, 'cash-tips-year', year],
    queryFn: () => getAnalyticsReport({ householdId, ...calendarYearRange(year), roles: [] }),
  };
}

export function CashTipsByYear({ householdId, now }: CashTipsByYearProps) {
  const currentYear = Number(edmontonToday(now).slice(0, 4));
  const [chosenYear, setChosenYear] = useState(currentYear);
  const [message, setMessage] = useState<string>();
  // Keyed under 'analytics' so a saved or changed shift refreshes it.
  // The current year's report, shared with the default selection, carries the
  // household's first active work date, which the year options start from.
  const current = useQuery(cashTipsYearQuery(householdId, currentYear));
  const years = cashTipsYearOptions(current.data?.firstActiveWorkDate, currentYear);
  // A chosen year that drops out of the options, such as when its shifts are
  // deleted and the first active year moves later, falls back to the newest.
  const year = years.includes(chosenYear) ? chosenYear : years[0] ?? currentYear;
  const { report, summary, exportSummary } = useCashTipsYear(householdId, year);

  function download(): void {
    if (!exportSummary) {
      return;
    }
    downloadCsv(cashTipsYearCsv(exportSummary), `tip-ledger-cash-tips-${year}.csv`);
    setMessage(`CSV for ${year} downloaded to this device.`);
  }

  return (
    <section aria-labelledby="cash-tips-year-heading" className="settings-section cash-tips-year">
      <h2 id="cash-tips-year-heading">Cash tips by year</h2>
      <label className="field">
        <span className="field__label">Year</span>
        <select
          aria-label="Year"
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
      {report.isError || summary === null ? <p role="alert">Unable to load {year}. Please refresh.</p> : null}
      {summary ? (
        <>
          <div aria-label={`Cash tips in ${year}`} className="table-scroll" role="region" tabIndex={0}>
            <table>
              <caption className="sr-only">Cash tips in {year}, by month</caption>
              <thead>
                <tr><th scope="col">Month</th><th scope="col">Cash tips</th><th scope="col">Due-back tips</th></tr>
              </thead>
              <tbody>
                {summary.months.map((month, index) => (
                  <tr key={month.month}>
                    <th scope="row">{MONTH_NAMES[index]}</th>
                    <td>{formatMoney(month.cashCents)}</td>
                    <td>{formatMoney(month.dueBackCents)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">{year} total</th>
                  <td>{formatMoney(summary.totalCashCents)}</td>
                  <td>{formatMoney(summary.totalDueBackCents)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
          <button className="button-secondary" disabled={!exportSummary} onClick={download} type="button">
            <Glyph name="download" size={18} />
            Download {year} CSV
          </button>
        </>
      ) : null}
      {message ? <p role="status">{message}</p> : null}
    </section>
  );
}
