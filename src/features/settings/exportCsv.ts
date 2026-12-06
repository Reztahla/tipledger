export type CanonicalExportSegment = {
  id: string;
  startMinute: number;
  endMinute: number;
  durationMinutes: number;
  role: 'normal' | 'supervisor';
  rateCentsPerHour: number;
  createdAt: string;
};

export type CanonicalExportShift = {
  id: string;
  workDate: string;
  status: string;
  createdBy: string;
  createdAt: string;
  durationMinutes: number;
  dueBackCents: number;
  cashCents: number;
  deductionCents: number;
  grossWageCents: number;
  netRecordedEarningsCents: number;
  segments: CanonicalExportSegment[];
};

export type CanonicalExportLedgerTransaction = {
  id: string;
  effectiveDate: string;
  kind: 'opening' | 'payout' | 'adjustment';
  signedAmountCents: number;
  status: string;
  createdBy: string | null;
  createdAt: string;
};

export type CanonicalExportDataset = {
  householdId: string;
  shifts: CanonicalExportShift[];
  ledgerTransactions: CanonicalExportLedgerTransaction[];
};

const COLUMNS = [
  'record_type',
  'id',
  'work_date',
  'start_time',
  'end_time',
  'role',
  'rate_cad',
  'hours',
  'due_back_cad',
  'cash_cad',
  'deduction_cad',
  'gross_wage_cad',
  'net_recorded_earnings_cad',
  'ledger_amount_cad',
  'status',
  'created_by',
  'created_at',
] as const;

type CsvRow = Record<(typeof COLUMNS)[number], string>;

type OrderedRow = {
  date: string;
  rank: number;
  createdAt: string;
  id: string;
  row: CsvRow;
};

function assertSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be a safe integer`);
  }
}

export function formatCad(cents: number): string {
  assertSafeInteger(cents, 'Cents');
  const sign = cents < 0 ? '-' : '';
  const absolute = Math.abs(cents);
  return `${sign}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, '0')}`;
}

// HH:MM preserves each integer minute exactly; a decimal-hour field cannot
// faithfully encode minute values such as one minute (1/60) without rounding.
function formatHours(minutes: number): string {
  assertSafeInteger(minutes, 'Duration minutes');
  if (minutes < 0) {
    throw new RangeError('Duration minutes must not be negative');
  }
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
}

function formatMinute(minute: number): string {
  assertSafeInteger(minute, 'Minute');
  if (minute < 0 || minute > 1440) {
    throw new RangeError('Minute must be within a day');
  }
  const normalized = minute === 1440 ? 0 : minute;
  return `${String(Math.floor(normalized / 60)).padStart(2, '0')}:${String(normalized % 60).padStart(2, '0')}`;
}

function neutralizeFormula(value: string): string {
  // Spreadsheet programs ignore leading whitespace/control characters before
  // evaluating a formula. Preserve the original value verbatim after the
  // apostrophe, then apply RFC 4180 escaping in this central serializer.
  return /^[\u0000-\u001f ]*[=+\-@]/.test(value) ? `'${value}` : value;
}

export function csvCell(value: string, formattedNumeric = false): string {
  const safeValue = formattedNumeric ? value : neutralizeFormula(value);
  return /[",\r\n]/.test(safeValue) ? `"${safeValue.replaceAll('"', '""')}"` : safeValue;
}

function emptyRow(): CsvRow {
  return Object.fromEntries(COLUMNS.map((column) => [column, ''])) as CsvRow;
}

function shiftRole(segments: CanonicalExportSegment[]): string {
  const roles = [...new Set(segments.map((segment) => segment.role))];
  if (roles.length === 1) {
    return roles[0];
  }
  return roles.length > 1 ? 'split' : '';
}

function compareOrderedRows(left: OrderedRow, right: OrderedRow): number {
  return left.date.localeCompare(right.date)
    || left.rank - right.rank
    || left.createdAt.localeCompare(right.createdAt)
    || left.id.localeCompare(right.id);
}

function createShiftRows(shift: CanonicalExportShift): OrderedRow[] {
  const row: CsvRow = {
    ...emptyRow(),
    record_type: 'shift',
    id: shift.id,
    work_date: shift.workDate,
    role: shiftRole(shift.segments),
    hours: formatHours(shift.durationMinutes),
    due_back_cad: formatCad(shift.dueBackCents),
    cash_cad: formatCad(shift.cashCents),
    deduction_cad: formatCad(shift.deductionCents),
    gross_wage_cad: formatCad(shift.grossWageCents),
    net_recorded_earnings_cad: formatCad(shift.netRecordedEarningsCents),
    status: shift.status,
    created_by: shift.createdBy,
    created_at: shift.createdAt,
  };
  const segmentRows = [...shift.segments]
    .sort((left, right) => left.startMinute - right.startMinute
      || left.endMinute - right.endMinute
      || left.createdAt.localeCompare(right.createdAt)
      || left.id.localeCompare(right.id))
    .map<OrderedRow>((segment) => ({
      date: shift.workDate,
      rank: 1,
      createdAt: segment.createdAt,
      id: segment.id,
      row: {
        ...emptyRow(),
        record_type: 'segment',
        id: segment.id,
        work_date: shift.workDate,
        start_time: formatMinute(segment.startMinute),
        end_time: formatMinute(segment.endMinute),
        role: segment.role,
        rate_cad: formatCad(segment.rateCentsPerHour),
        hours: formatHours(segment.durationMinutes),
        status: shift.status,
        created_by: shift.createdBy,
        created_at: segment.createdAt,
      },
    }));

  return [{ date: shift.workDate, rank: 0, createdAt: shift.createdAt, id: shift.id, row }, ...segmentRows];
}

function createLedgerRow(transaction: CanonicalExportLedgerTransaction): OrderedRow {
  return {
    date: transaction.effectiveDate,
    rank: 2,
    createdAt: transaction.createdAt,
    id: transaction.id,
    row: {
      ...emptyRow(),
      record_type: transaction.kind,
      id: transaction.id,
      work_date: transaction.effectiveDate,
      ledger_amount_cad: formatCad(transaction.signedAmountCents),
      status: transaction.status,
      created_by: transaction.createdBy ?? '',
      created_at: transaction.createdAt,
    },
  };
}

/** Produces a UTF-8 RFC 4180 CSV; exporting is pure and never performs network I/O. */
export function exportCanonicalCsv(dataset: CanonicalExportDataset): string {
  const orderedRows = [
    ...dataset.shifts.flatMap(createShiftRows),
    ...dataset.ledgerTransactions.map(createLedgerRow),
  ].sort(compareOrderedRows);

  const lines = [
    COLUMNS.join(','),
    ...orderedRows.map(({ row }) => COLUMNS.map((column) => (
      csvCell(row[column], column.endsWith('_cad'))
    )).join(',')),
  ];
  return `${lines.join('\r\n')}\r\n`;
}
