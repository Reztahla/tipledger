import { describe, expect, it } from 'vitest';
import type { ShiftDetails } from '../../db/shiftQueries';
import type { Role } from '../../domain/types';
import { describeLastShift, lastShiftCopy } from './lastShift';

const householdId = '00000000-0000-0000-0000-000000000100';
const userId = '00000000-0000-0000-0000-000000000001';

type SegmentInput = { startMinute: number; endMinute: number; role?: Role };

function shift(id: string, workDate: string, segments: SegmentInput[], overrides: Partial<ShiftDetails> = {}): ShiftDetails {
  return {
    id: `00000000-0000-0000-0000-${id.padStart(12, '0')}`,
    householdId,
    workDate,
    version: 1,
    status: 'active',
    note: 'Closed the patio',
    segments: segments.map((segment, index) => ({
      id: `00000000-0000-0000-0001-${String(index + 1).padStart(12, '0')}`,
      startMinute: segment.startMinute,
      endMinute: segment.endMinute,
      durationMinutes: 240,
      role: segment.role ?? 'normal',
      rateCentsPerHour: 1000,
    })),
    dueBackCents: 9_000,
    cashCents: 2_000,
    deductionCents: 500,
    deductionReason: 'Uniform',
    durationMinutes: 240,
    grossWageCents: 4_000,
    netWageCents: 3_500,
    totalTipCents: 11_000,
    grossEarningsCents: 15_000,
    netRecordedEarningsCents: 14_500,
    createdBy: userId,
    createdAt: `${workDate}T23:00:00.000Z`,
    updatedAt: `${workDate}T23:00:00.000Z`,
    sourceEntryId: null,
    sourceEntryCount: 0,
    auditEventCount: 0,
    corrected: false,
    payoutState: 'outstanding',
    provenance: 'manual',
    roleKind: 'normal',
    roles: ['normal'],
    ...overrides,
  };
}

describe('lastShiftCopy', () => {
  it('copies only the latest shift’s times and roles, not its tips, deduction or note', () => {
    const older = shift('1', '2026-08-05', [{ startMinute: 1020, endMinute: 1380 }]);
    const latest = shift('2', '2026-08-07', [
      { startMinute: 660, endMinute: 900 },
      { startMinute: 1020, endMinute: 1350, role: 'supervisor' },
    ]);

    expect(lastShiftCopy([latest, older])).toEqual({
      workDate: '2026-08-07',
      segments: [
        { start: '11:00', end: '15:00', role: 'normal' },
        { start: '17:00', end: '22:30', role: 'supervisor' },
      ],
    });
  });

  it('takes the later start on the same work date, with times after midnight counted as late', () => {
    const lunch = shift('1', '2026-08-07', [{ startMinute: 660, endMinute: 900 }], { createdAt: '2026-08-08T03:00:00.000Z' });
    const dinner = shift('2', '2026-08-07', [{ startMinute: 1020, endMinute: 1380 }], { createdAt: '2026-08-07T22:00:00.000Z' });
    const afterMidnight = shift('3', '2026-08-07', [{ startMinute: 30, endMinute: 120 }], { createdAt: '2026-08-07T21:00:00.000Z' });

    expect(lastShiftCopy([lunch, dinner])?.segments).toEqual([{ start: '17:00', end: '23:00', role: 'normal' }]);
    expect(lastShiftCopy([dinner, afterMidnight, lunch])?.segments).toEqual([{ start: '00:30', end: '02:00', role: 'normal' }]);
  });

  it('breaks a tie on start time with the shift created last', () => {
    const first = shift('1', '2026-08-07', [{ startMinute: 1020, endMinute: 1380 }], { createdAt: '2026-08-07T23:00:00.000Z' });
    const second = shift('2', '2026-08-07', [{ startMinute: 1020, endMinute: 1350, role: 'supervisor' }], { createdAt: '2026-08-08T01:00:00.000Z' });

    expect(lastShiftCopy([second, first])?.segments).toEqual([{ start: '17:00', end: '22:30', role: 'supervisor' }]);
    expect(lastShiftCopy([first, second])?.segments).toEqual([{ start: '17:00', end: '22:30', role: 'supervisor' }]);
  });

  it('ignores deleted shifts', () => {
    const active = shift('1', '2026-08-05', [{ startMinute: 1020, endMinute: 1380 }]);
    const deleted = shift('2', '2026-08-07', [{ startMinute: 660, endMinute: 900 }], { status: 'deleted' });

    expect(lastShiftCopy([deleted, active])?.workDate).toBe('2026-08-05');
  });

  it('keeps overnight segments and an end at midnight', () => {
    expect(lastShiftCopy([shift('1', '2026-08-07', [{ startMinute: 1080, endMinute: 90 }])])?.segments)
      .toEqual([{ start: '18:00', end: '01:30', role: 'normal' }]);
    expect(lastShiftCopy([shift('1', '2026-08-07', [{ startMinute: 960, endMinute: 1440 }])])?.segments)
      .toEqual([{ start: '16:00', end: '00:00', role: 'normal' }]);
  });

  it('offers nothing when the latest shift can’t be edited in the form, rather than an older shift', () => {
    const older = shift('1', '2026-08-05', [{ startMinute: 1020, endMinute: 1380 }]);
    const threeSegments = shift('2', '2026-08-07', [
      { startMinute: 600, endMinute: 660 },
      { startMinute: 720, endMinute: 780 },
      { startMinute: 1020, endMinute: 1380 },
    ]);
    const fullDay = shift('3', '2026-08-07', [{ startMinute: 0, endMinute: 1440 }]);

    expect(lastShiftCopy([threeSegments, older])).toBeNull();
    expect(lastShiftCopy([fullDay, older])).toBeNull();
  });

  it('offers nothing when there is no active shift', () => {
    expect(lastShiftCopy([])).toBeNull();
    expect(lastShiftCopy([shift('1', '2026-08-07', [{ startMinute: 1020, endMinute: 1380 }], { status: 'deleted' })])).toBeNull();
  });
});

describe('describeLastShift', () => {
  it('names the work date and each segment’s times', () => {
    expect(describeLastShift({ workDate: '2026-08-07', segments: [{ start: '17:00', end: '23:00', role: 'normal' }] }))
      .toBe('Friday, August 7 · 17:00–23:00');
    expect(describeLastShift({
      workDate: '2026-08-07',
      segments: [
        { start: '11:00', end: '15:00', role: 'normal' },
        { start: '17:00', end: '22:30', role: 'supervisor' },
      ],
    })).toBe('Friday, August 7 · 11:00–15:00, 17:00–22:30');
  });
});
