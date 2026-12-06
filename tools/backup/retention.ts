const LIMITS = { daily: 14, weekly: 8, monthly: 12 } as const;

function isoWeek(date: Date): { year: number; week: number } {
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const weekday = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - weekday);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  return { year: target.getUTCFullYear(), week: Math.ceil((((target.getTime() - yearStart.getTime()) / 86400000) + 1) / 7) };
}

function timestamp(date: Date): string {
  return date.toISOString().replace(/:/g, '').replace(/\.\d{3}Z$/, 'Z');
}

// Scheduled runs happen several times a day because GitHub starts scheduled
// workflows late and sometimes not at all. Each run adds a daily copy; the
// first run in an ISO week or calendar month that has no copy yet also adds
// that week's or month's copy, so a skipped Sunday or 1st loses nothing.
export function storageKeysForRun(environment: 'production' | 'staging', date: Date, existingKeys: readonly string[] = []): string[] {
  const keys = [`${environment}/daily/${timestamp(date)}.tlbk`];
  const week = isoWeek(date);
  const weeklyKey = `${environment}/weekly/${week.year}-W${String(week.week).padStart(2, '0')}.tlbk`;
  if (!existingKeys.includes(weeklyKey)) keys.push(weeklyKey);
  const monthlyKey = `${environment}/monthly/${date.toISOString().slice(0, 7)}.tlbk`;
  if (!existingKeys.includes(monthlyKey)) keys.push(monthlyKey);
  return keys;
}

export function retentionPlan(objects: string[]): { keep: string[]; remove: string[] } {
  const keep = new Set<string>();
  const managed = new Set<string>();
  const patterns = {
    daily: /^([^/]+\/daily\/\d{4}-\d{2}-\d{2})T\d{6}Z\.tlbk$/,
    weekly: /^[^/]+\/weekly\/\d{4}-W\d{2}\.tlbk$/,
    monthly: /^[^/]+\/monthly\/\d{4}-\d{2}\.tlbk$/,
  } as const;
  objects.filter((key) => key.includes('/checkpoints/')).forEach((key) => keep.add(key));
  for (const [kind, limit] of Object.entries(LIMITS) as Array<[keyof typeof LIMITS, number]>) {
    const category = objects.filter((key) => patterns[kind].test(key));
    category.forEach((key) => managed.add(key));
    const newestFirst = category.sort((left, right) => right.localeCompare(left));
    if (kind === 'daily') {
      // Keep the newest copy from each of the most recent UTC days.
      const newestPerDay = new Map<string, string>();
      for (const key of newestFirst) {
        const day = patterns.daily.exec(key)?.[1];
        if (day && !newestPerDay.has(day)) newestPerDay.set(day, key);
      }
      [...newestPerDay.values()].slice(0, limit).forEach((key) => keep.add(key));
    } else {
      newestFirst.slice(0, limit).forEach((key) => keep.add(key));
    }
  }
  objects.filter((key) => !managed.has(key)).forEach((key) => keep.add(key));
  return {
    keep: [...keep].sort(),
    remove: objects.filter((key) => managed.has(key) && !keep.has(key)).sort(),
  };
}
