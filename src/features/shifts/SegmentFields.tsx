import { useState } from 'react';
import type { Role } from '../../domain/types';
import { effectiveRateCents, type DatedWageRate } from '../../domain/wageRates';
import { formatMoney } from '../../ui/format';
import {
  minutesToTimeInput,
  timeInputToMinutes,
  type FormSegment,
  type ShiftFormErrors,
} from './shiftFormSchema';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

type SegmentFieldsProps = {
  index: 0 | 1;
  segment: FormSegment;
  errors: ShiftFormErrors;
  disabled?: boolean;
  // Undefined while rates load, or offline before they ever loaded.
  wageRates?: readonly DatedWageRate[];
  workDate: string;
  onChange: (segment: FormSegment) => void;
  onSplit?: (segments: [FormSegment, FormSegment]) => void;
};

function segmentDurationMinutes(startMinute: number, endMinute: number): number {
  return endMinute > startMinute ? endMinute - startMinute : 1440 - startMinute + endMinute;
}

function midpointTimeInput(startMinute: number, endMinute: number): string {
  const duration = segmentDurationMinutes(startMinute, endMinute);
  return minutesToTimeInput((startMinute + Math.floor(duration / 2)) % 1440);
}

function isValidHandoffTime(startMinute: number, endMinute: number, handoffMinute: number): boolean {
  const duration = segmentDurationMinutes(startMinute, endMinute);
  const offset = (handoffMinute - startMinute + 1440) % 1440;
  return offset > 0 && offset < duration;
}

function FieldError({ id, message }: { id: string; message?: string }) {
  return message ? <p className="field-error" id={id}>{message}</p> : null;
}

// The rate in effect on the work date, as save_shift will pick it. Without
// loaded rates, a valid date or a rate in effect, the option shows no amount.
function shownRateCents(wageRates: readonly DatedWageRate[] | undefined, role: Role, workDate: string): number | undefined {
  return wageRates && ISO_DATE.test(workDate) ? effectiveRateCents(wageRates, role, workDate) : undefined;
}

function RoleOption({ checked, isFirst, name, onSelect, rateCents, role }: {
  checked: boolean;
  isFirst: boolean;
  name: string;
  onSelect: () => void;
  rateCents: number | undefined;
  role: Role;
}) {
  return (
    <label className="segmented__option">
      <input checked={checked} name={name} onChange={onSelect} type="radio" />
      {isFirst ? null : <><span className="sr-only">Second segment</span>{' '}</>}
      <span className="segmented__title">{role === 'normal' ? (isFirst ? 'Normal' : 'normal') : (isFirst ? 'Supervisor' : 'supervisor')}</span>
      {rateCents === undefined ? null : <>{' '}<span className="segmented__detail">({formatMoney(rateCents)}/hr)</span></>}
    </label>
  );
}

export function SegmentFields({ index, segment, errors, disabled = false, wageRates, workDate, onChange, onSplit }: SegmentFieldsProps) {
  const isFirst = index === 0;
  const startLabel = isFirst ? 'Start time' : 'Second segment start time';
  const endLabel = isFirst ? 'End time' : 'Second segment end time';
  const startError = errors[`segment${index}Start` as 'segment0Start' | 'segment1Start'];
  const endError = errors[`segment${index}End` as 'segment0End' | 'segment1End'];
  const [splitting, setSplitting] = useState(false);
  const [handoffTime, setHandoffTime] = useState('');

  const startMinute = timeInputToMinutes(segment.start);
  const endMinute = timeInputToMinutes(segment.end);
  const canSplit = Boolean(onSplit)
    && isFirst
    && startMinute !== undefined
    && endMinute !== undefined
    && startMinute !== endMinute
    && segmentDurationMinutes(startMinute, endMinute) >= 2;
  const handoffMinute = timeInputToMinutes(handoffTime);
  const handoffValid = canSplit
    && handoffMinute !== undefined
    && isValidHandoffTime(startMinute, endMinute, handoffMinute);
  const handoffError = splitting && canSplit && !handoffValid
    ? `Choose a handoff time between ${segment.start} and ${segment.end}.`
    : undefined;

  function openSplit() {
    if (!canSplit || startMinute === undefined || endMinute === undefined) {
      return;
    }
    setHandoffTime(midpointTimeInput(startMinute, endMinute));
    setSplitting(true);
  }

  function applySplit() {
    if (!onSplit || !handoffValid) {
      return;
    }
    onSplit([
      { start: segment.start, end: handoffTime, role: 'normal' },
      { start: handoffTime, end: segment.end, role: 'supervisor' },
    ]);
    setSplitting(false);
  }

  return (
    <fieldset className="form-group shift-segment" disabled={disabled}>
      <legend>{isFirst ? 'First work segment' : 'Second work segment'}</legend>
      <div aria-label={isFirst ? 'Role' : 'Second segment role'} className="segmented role-toggle" role="radiogroup">
        <RoleOption
          checked={segment.role === 'normal'}
          isFirst={isFirst}
          name={`segment-${index}-role`}
          onSelect={() => onChange({ ...segment, role: 'normal' })}
          rateCents={shownRateCents(wageRates, 'normal', workDate)}
          role="normal"
        />
        <RoleOption
          checked={segment.role === 'supervisor'}
          isFirst={isFirst}
          name={`segment-${index}-role`}
          onSelect={() => onChange({ ...segment, role: 'supervisor' })}
          rateCents={shownRateCents(wageRates, 'supervisor', workDate)}
          role="supervisor"
        />
      </div>
      <div className="time-fields">
        <label className="field">
          <span className="field__label">{startLabel}</span>
          <input
            aria-describedby={startError ? `segment-${index}-start-error` : undefined}
            aria-invalid={Boolean(startError)}
            onChange={(event) => onChange({ ...segment, start: event.target.value })}
            type="time"
            value={segment.start}
          />
        </label>
        <label className="field">
          <span className="field__label">{endLabel}</span>
          <input
            aria-describedby={endError ? `segment-${index}-end-error` : undefined}
            aria-invalid={Boolean(endError)}
            onChange={(event) => onChange({ ...segment, end: event.target.value })}
            type="time"
            value={segment.end}
          />
        </label>
      </div>
      <FieldError id={`segment-${index}-start-error`} message={startError} />
      <FieldError id={`segment-${index}-end-error`} message={endError} />
      {canSplit ? (
        splitting ? (
          <div className="optional-fields">
            <label className="field">
              <span className="field__label">Handoff time</span>
              <input
                aria-describedby={handoffError ? 'split-handoff-error' : undefined}
                aria-invalid={Boolean(handoffError)}
                onChange={(event) => setHandoffTime(event.target.value)}
                type="time"
                value={handoffTime}
              />
            </label>
            <FieldError id="split-handoff-error" message={handoffError} />
            <div className="reveal-row">
              <button
                className="quiet-button"
                disabled={disabled || !handoffValid}
                onClick={applySplit}
                type="button"
              >
                Apply split
              </button>
              <button
                className="quiet-button"
                disabled={disabled}
                onClick={() => setSplitting(false)}
                type="button"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <button
            className="quiet-button"
            disabled={disabled}
            onClick={openSplit}
            type="button"
          >
            Split shift
          </button>
        )
      ) : null}
    </fieldset>
  );
}
