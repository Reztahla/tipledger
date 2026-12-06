import type { ShiftDetails } from '../../db/shiftQueries';

/** Where a shift came from, named the same in the history filter and in shift details. */
export const PROVENANCE_LABELS: Record<ShiftDetails['provenance'], string> = {
  imported: 'Imported source',
  corrected: 'Corrected source',
  manual: 'Manual entry',
};
