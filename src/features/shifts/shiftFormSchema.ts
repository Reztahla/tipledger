import { z } from 'zod';
import type { Role } from '../../domain/types';

export type FormSegment = {
  start: string;
  end: string;
  role: Role;
};

export type ShiftFormValues = {
  workDate: string;
  segments: FormSegment[];
  dueBack: string;
  cash: string;
  deduction: string;
  deductionReason: string;
  note: string;
};

export type ValidatedShiftForm = {
  workDate: string;
  segments: Array<{ startMinute: number; endMinute: number; role: Role }>;
  dueBackCents: number;
  cashCents: number;
  deductionCents: number;
  deductionReason: string | null;
  note: string | null;
};

export type ShiftFormErrors = Partial<Record<
  | 'workDate'
  | 'dueBack'
  | 'cash'
  | 'deduction'
  | 'deductionReason'
  | 'note'
  | 'segment0Start'
  | 'segment0End'
  | 'segment1Start'
  | 'segment1End'
  | 'segments',
  string
>>;

export type ShiftFormValidation = {
  errors: ShiftFormErrors;
  value?: ValidatedShiftForm;
};

const ROLE_SCHEMA = z.enum(['normal', 'supervisor']);

export const ShiftFormValuesSchema = z.object({
  workDate: z.string(),
  segments: z.array(z.object({ start: z.string(), end: z.string(), role: ROLE_SCHEMA }).strict()).min(1).max(2),
  dueBack: z.string(),
  cash: z.string(),
  deduction: z.string(),
  deductionReason: z.string(),
  note: z.string(),
}).strict();

function isPostgresDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const [year, month, day] = value.split('-').map(Number);
  if (year < 1) {
    return false;
  }
  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month - 1, day);
  return parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month - 1
    && parsed.getUTCDate() === day;
}

export function parseCadCents(value: string): { cents: number } | { error: string } {
  const trimmed = value.trim();
  if (trimmed === '') {
    return { cents: 0 };
  }
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(trimmed)) {
    return { error: 'Enter a non-negative CAD amount with up to 2 decimal places.' };
  }

  const [dollars, rawCents = ''] = trimmed.split('.');
  const cents = BigInt(dollars) * 100n + BigInt(rawCents.padEnd(2, '0'));
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { error: 'Enter a smaller CAD amount.' };
  }

  return { cents: Number(cents) };
}

export function timeInputToMinutes(value: string): number | undefined {
  const match = /^(?:([01]\d|2[0-3])):([0-5]\d)$/.exec(value);
  if (!match) {
    return undefined;
  }

  return Number(match[1]) * 60 + Number(match[2]);
}

export function minutesToTimeInput(minute: number): string {
  const normalized = minute === 1440 ? 0 : minute;
  const hour = Math.floor(normalized / 60);
  const minutes = normalized % 60;
  return `${String(hour).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

/** Why the shift form can't edit a saved shift's segments. */
export type ShiftFormEditBlocker = 'too-many-segments' | 'full-day-segment';

/**
 * Null when the shift form can edit these segments: at most two, and none
 * running 00:00–24:00.
 */
export function shiftFormEditBlocker(
  segments: readonly { startMinute: number; endMinute: number }[],
): ShiftFormEditBlocker | null {
  if (segments.length > 2) {
    return 'too-many-segments';
  }
  if (segments.some((segment) => segment.startMinute === 0 && segment.endMinute === 1440)) {
    return 'full-day-segment';
  }
  return null;
}

function intervals(startMinute: number, endMinute: number) {
  if (endMinute > startMinute) {
    return [[startMinute, endMinute]] as const;
  }
  return [
    [startMinute, 1440],
    ...(endMinute > 0 ? [[0, endMinute] as const] : []),
  ];
}

function hasOverlap(segments: ValidatedShiftForm['segments']): boolean {
  const ranges = segments.flatMap((segment, index) => (
    intervals(segment.startMinute, segment.endMinute).map(([start, end]) => ({ index, start, end }))
  ));

  return ranges.some((left, index) => ranges.slice(index + 1).some((right) => (
    left.index !== right.index && left.start < right.end && right.start < left.end
  )));
}

export function validateShiftForm(values: ShiftFormValues): ShiftFormValidation {
  const shape = ShiftFormValuesSchema.safeParse(values);
  if (!shape.success) {
    return { errors: { segments: 'Shift details are invalid.' } };
  }

  const errors: ShiftFormErrors = {};
  if (!isPostgresDate(values.workDate)) {
    errors.workDate = 'Enter a valid work date.';
  }

  const parsedMoney = {
    dueBack: parseCadCents(values.dueBack),
    cash: parseCadCents(values.cash),
    deduction: parseCadCents(values.deduction),
  };
  (Object.entries(parsedMoney) as Array<[keyof typeof parsedMoney, { cents: number } | { error: string }]>).forEach(([field, result]) => {
    if ('error' in result) {
      errors[field] = result.error;
    }
  });

  const parsedSegments: ValidatedShiftForm['segments'] = [];
  values.segments.forEach((segment, index) => {
    const startMinute = timeInputToMinutes(segment.start);
    const endMinute = timeInputToMinutes(segment.end);
    const startKey = `segment${index}Start` as 'segment0Start' | 'segment1Start';
    const endKey = `segment${index}End` as 'segment0End' | 'segment1End';

    if (startMinute === undefined) {
      errors[startKey] = 'Start time is required.';
    }
    if (endMinute === undefined) {
      errors[endKey] = 'End time is required.';
    }
    if (startMinute !== undefined && endMinute !== undefined) {
      if (startMinute === endMinute) {
        errors[endKey] = 'End time must be different from start time.';
      } else {
        parsedSegments.push({ startMinute, endMinute, role: segment.role });
      }
    }
  });

  if (parsedSegments.length === values.segments.length && hasOverlap(parsedSegments)) {
    errors.segments = 'Segments cannot overlap, including overnight.';
  }

  const deductionCents = 'cents' in parsedMoney.deduction ? parsedMoney.deduction.cents : undefined;
  const reason = values.deductionReason.trim();
  if (deductionCents !== undefined && deductionCents > 0 && reason === '') {
    errors.deductionReason = 'A deduction reason is required.';
  }
  if (reason.length > 250) {
    errors.deductionReason = 'Keep the deduction reason to 250 characters or fewer.';
  }

  const note = values.note.trim();
  if (note.length > 500) {
    errors.note = 'Keep the note to 500 characters or fewer.';
  }

  if (Object.keys(errors).length > 0
    || !('cents' in parsedMoney.dueBack)
    || !('cents' in parsedMoney.cash)
    || !('cents' in parsedMoney.deduction)
    || parsedSegments.length !== values.segments.length) {
    return { errors };
  }

  return {
    errors,
    value: {
      workDate: values.workDate,
      segments: parsedSegments,
      dueBackCents: parsedMoney.dueBack.cents,
      cashCents: parsedMoney.cash.cents,
      deductionCents: parsedMoney.deduction.cents,
      deductionReason: parsedMoney.deduction.cents > 0 ? reason : null,
      note: note || null,
    },
  };
}
