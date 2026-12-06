import type { PlannedShift } from '../../db/schedule';
import { minutesToTimeInput } from '../shifts/shiftFormSchema';
import type { ShiftPrefill } from '../shifts/ShiftForm';

/** The shift form's starting values for logging a planned shift. */
export function plannedShiftPrefill(shift: PlannedShift): ShiftPrefill {
  return {
    plannedShiftId: shift.id,
    workDate: shift.workDate,
    start: minutesToTimeInput(shift.startMinute),
    end: shift.endMinute === null ? '' : minutesToTimeInput(shift.endMinute),
  };
}
