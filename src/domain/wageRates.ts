import type { IsoDate, Role, WorkSegmentDraft } from './types';

export type DatedWageRate = {
  role: Role;
  rateCentsPerHour: number;
  effectiveFrom: IsoDate;
  effectiveTo: IsoDate | null;
};

// Mirrors save_shift: effective_from is inclusive, effective_to is exclusive,
// and the latest effective_from wins.
export function effectiveRateCents(rates: readonly DatedWageRate[], role: Role, workDate: IsoDate): number | undefined {
  let match: DatedWageRate | undefined;
  for (const rate of rates) {
    if (
      rate.role === role
      && rate.effectiveFrom <= workDate
      && (rate.effectiveTo === null || rate.effectiveTo > workDate)
      && (!match || rate.effectiveFrom > match.effectiveFrom)
    ) {
      match = rate;
    }
  }
  return match?.rateCentsPerHour;
}

export function applyEffectiveRates(
  segments: readonly Omit<WorkSegmentDraft, 'rateCentsPerHour'>[],
  rates: readonly DatedWageRate[],
  workDate: IsoDate,
): WorkSegmentDraft[] | undefined {
  const rated: WorkSegmentDraft[] = [];
  for (const segment of segments) {
    const rateCentsPerHour = effectiveRateCents(rates, segment.role, workDate);
    if (rateCentsPerHour === undefined) {
      return undefined;
    }
    rated.push({ ...segment, rateCentsPerHour });
  }
  return rated;
}
