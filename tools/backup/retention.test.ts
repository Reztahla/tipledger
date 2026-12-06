import { retentionPlan, storageKeysForRun } from './retention';

describe('backup retention', () => {
  it('keeps 14 daily, 8 weekly, and 12 monthly encrypted checkpoints', () => {
    const objects = [
      ...Array.from({ length: 20 }, (_, index) => `production/daily/2026-08-${String(20 - index).padStart(2, '0')}T030000Z.tlbk`),
      ...Array.from({ length: 11 }, (_, index) => `production/weekly/2026-W${String(30 - index).padStart(2, '0')}.tlbk`),
      ...Array.from({ length: 15 }, (_, index) => {
        const month = new Date(Date.UTC(2026, 11 - index, 1)).toISOString().slice(0, 7);
        return `production/monthly/${month}.tlbk`;
      }),
      'production/checkpoints/2026-08-01T030000Z-pre-import.tlbk',
    ];

    const plan = retentionPlan(objects);
    expect(plan.keep.filter((key) => key.includes('/daily/'))).toHaveLength(14);
    expect(plan.keep.filter((key) => key.includes('/weekly/'))).toHaveLength(8);
    expect(plan.keep.filter((key) => key.includes('/monthly/'))).toHaveLength(12);
    expect(plan.keep).toContain('production/checkpoints/2026-08-01T030000Z-pre-import.tlbk');
    expect(plan.remove).toHaveLength(12);
  });

  it('keeps only the newest daily copy of each UTC day when backups run several times a day', () => {
    const days = Array.from({ length: 16 }, (_, index) => `2026-08-${String(index + 1).padStart(2, '0')}`);
    const runs = ['001700', '061700', '121700', '181700'];
    const objects = days.flatMap((day) => runs.map((time) => `production/daily/${day}T${time}Z.tlbk`));

    const plan = retentionPlan(objects);
    const keptDaily = plan.keep.filter((key) => key.includes('/daily/'));
    expect(keptDaily).toEqual(days.slice(2).map((day) => `production/daily/${day}T181700Z.tlbk`));
    expect(plan.keep).toContain('production/daily/2026-08-16T181700Z.tlbk');
    expect(plan.remove).toHaveLength(objects.length - 14);
  });

  it('adds a weekly or monthly copy when that week or month has none yet', () => {
    expect(storageKeysForRun('production', new Date('2026-08-01T03:00:00Z'))).toEqual([
      'production/daily/2026-08-01T030000Z.tlbk',
      'production/weekly/2026-W31.tlbk',
      'production/monthly/2026-08.tlbk',
    ]);
    const existing = ['production/weekly/2026-W31.tlbk', 'production/monthly/2026-08.tlbk'];
    expect(storageKeysForRun('production', new Date('2026-08-02T03:00:00Z'), existing)).toEqual([
      'production/daily/2026-08-02T030000Z.tlbk',
    ]);
    // A Monday run still takes the new week's copy when no Sunday run happened.
    expect(storageKeysForRun('production', new Date('2026-08-03T06:17:00Z'), existing)).toEqual([
      'production/daily/2026-08-03T061700Z.tlbk',
      'production/weekly/2026-W32.tlbk',
    ]);
  });

  it('never deletes an object outside the positively managed retention categories', () => {
    const approvedManualCopy = 'production/recovery/approved-manual-copy.tlbk';
    const futureCategory = 'production/yearly/2026.tlbk';
    const plan = retentionPlan([
      approvedManualCopy,
      futureCategory,
      ...Array.from({ length: 15 }, (_, index) =>
        `production/daily/2026-07-${String(31 - index).padStart(2, '0')}T030000Z.tlbk`),
    ]);

    expect(plan.keep).toEqual(expect.arrayContaining([approvedManualCopy, futureCategory]));
    expect(plan.remove).not.toEqual(expect.arrayContaining([approvedManualCopy, futureCategory]));
    expect(plan.remove).toHaveLength(1);
  });
});
