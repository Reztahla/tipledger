import { useState } from 'react';
import { allTimeRange, currentMonthRange, currentYearRange, mondayWeekRange, payPeriodRange, readPayPeriodAnchor, writePayPeriodAnchor, type DateRange } from './range';

export type PeriodPreset = 'week' | 'payPeriod' | 'month' | 'year' | 'all' | 'custom';

type PeriodPickerProps = {
  value: DateRange;
  preset: PeriodPreset;
  now?: Date;
  onPresetChange: (preset: PeriodPreset, range: DateRange) => void;
  onStartDateChange: (startDate: string) => void;
  onEndDateChange: (endDate: string) => void;
};

const PRESETS: Array<{ id: Exclude<PeriodPreset, 'custom'>; label: string; range: (now: Date, anchor: string) => DateRange }> = [
  { id: 'week', label: 'This week', range: mondayWeekRange },
  { id: 'payPeriod', label: 'Pay period', range: (now, anchor) => payPeriodRange(anchor, now) },
  { id: 'month', label: 'This month', range: currentMonthRange },
  { id: 'year', label: 'This year', range: currentYearRange },
  { id: 'all', label: 'All time', range: allTimeRange },
];

export function PeriodPicker({
  value,
  preset,
  now = new Date(),
  onPresetChange,
  onStartDateChange,
  onEndDateChange,
}: PeriodPickerProps) {
  const [anchor, setAnchor] = useState(readPayPeriodAnchor);
  return (
    <section aria-label="Report period" className="period-picker">
      <div aria-label="Period presets" className="segmented period-picker__presets" role="group">
        {PRESETS.map((item) => (
          <button
            aria-pressed={preset === item.id}
            className="segmented__option"
            key={item.id}
            onClick={() => onPresetChange(item.id, item.range(now, anchor))}
            type="button"
          >
            {item.label}
          </button>
        ))}
      </div>
      <details className="period-picker__advanced" open={preset === 'custom' ? true : undefined}>
        <summary>Advanced dates</summary>
        <div className="period-picker__advanced-fields field-pair">
          <label className="field">
            <span className="field__label">Pay period anchor</span>
            <input
              onChange={(event) => {
                const nextAnchor = writePayPeriodAnchor(event.target.value);
                setAnchor(nextAnchor);
                if (preset === 'payPeriod') onPresetChange('payPeriod', payPeriodRange(nextAnchor, now));
              }}
              type="date"
              value={anchor}
            />
          </label>
          <label className="field">
            <span className="field__label">Report start date</span>
            <input onChange={(event) => onStartDateChange(event.target.value)} type="date" value={value.startDate} />
          </label>
          <label className="field">
            <span className="field__label">Report end date</span>
            <input onChange={(event) => onEndDateChange(event.target.value)} type="date" value={value.endDate} />
          </label>
        </div>
      </details>
    </section>
  );
}
