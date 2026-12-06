import { describe, expect, it } from 'vitest';
import { buildInfo, versionLabel } from './appVersion';

describe('versionLabel', () => {
  // Some ICU releases abbreviate September as "Sept." for en-CA.
  it('shows the commit and the build date in Edmonton', () => {
    expect(versionLabel({ commit: 'abc1234', builtAt: '2026-09-28T18:00:00.000Z' })).toMatch(/^Version abc1234 · Built Sept?\.? 28, 2026$/);
    // 03:00 UTC is still the previous evening in Edmonton.
    expect(versionLabel({ commit: 'abc1234', builtAt: '2026-09-28T03:00:00.000Z' })).toMatch(/^Version abc1234 · Built Sept?\.? 27, 2026$/);
  });

  it('shows only the commit when the build time is unreadable', () => {
    expect(versionLabel({ commit: 'dev', builtAt: 'not a date' })).toBe('Version dev');
  });

  it('describes the running bundle', () => {
    expect(buildInfo.commit).toMatch(/^(?:[0-9a-f]{7,}|dev)$/);
    expect(Number.isNaN(new Date(buildInfo.builtAt).getTime())).toBe(false);
    expect(versionLabel()).toBe(versionLabel(buildInfo));
  });
});
