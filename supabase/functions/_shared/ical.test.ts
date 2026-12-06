// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import utcOwnShifts from './fixtures/utc-own-shifts.ics?raw';
import localTimes from './fixtures/local-times.ics?raw';
import loginPage from './fixtures/login-page.html?raw';
import {
  ICalendarError,
  MAX_EVENT_PROPERTIES,
  MAX_ICALENDAR_PHYSICAL_LINES,
  MAX_OFFSET_FORMATTERS,
  MAX_RAW_VEVENTS,
  MAX_TIME_ZONE_IDS_PER_FEED,
  offsetFormatterCacheSize,
  parseDuration,
  parseICalendar,
  resolveTimeZone,
} from './ical.ts';

const FIXTURES: Record<string, string> = {
  'utc-own-shifts.ics': utcOwnShifts,
  'local-times.ics': localTimes,
  'login-page.html': loginPage,
};

function fixture(name: string): string {
  return FIXTURES[name];
}

describe('parseICalendar with UTC times', () => {
  const result = parseICalendar(fixture('utc-own-shifts.ics'));

  it('reads each event with its UID and UTC instants', () => {
    expect(result.events.map((event) => [event.uid, event.startsAt, event.endsAt])).toEqual([
      ['synthetic-shift-0001@fixture.test', '2026-10-23T22:30:00.000Z', '2026-10-24T06:00:00.000Z'],
      ['synthetic-shift-0002@fixture.test', '2026-10-25T00:00:00.000Z', '2026-10-25T08:00:00.000Z'],
      ['synthetic-shift-0003@fixture.test', '2026-10-27T23:00:00.000Z', '2026-10-28T05:00:00.000Z'],
    ]);
  });

  it('marks STATUS:CANCELLED events as cancelled', () => {
    expect(result.events.map((event) => event.cancelled)).toEqual([false, false, true]);
  });

  it('keeps nothing but the fields TipLedger needs', () => {
    expect(Object.keys(result.events[0]).sort()).toEqual(['cancelled', 'endsAt', 'sequence', 'startsAt', 'uid']);
    // Event titles can name the restaurant or coworkers, so they are never read.
    expect(JSON.stringify(result)).not.toContain('Synthetic Bistro');
    expect(JSON.stringify(result)).not.toContain('Alarm summary');
    expect(JSON.stringify(result)).not.toContain('Synthetic Street');
    expect(JSON.stringify(result)).not.toContain('Synthetic description');
  });
});

describe('parseICalendar with local times', () => {
  const result = parseICalendar(fixture('local-times.ics'));
  const byUid = new Map(result.events.map((event) => [event.uid, event]));

  it('keeps Edmonton local times on UTC−6 after Alberta stopped changing its clocks', () => {
    expect(byUid.get('local-before-dst-end')).toMatchObject({
      startsAt: '2026-10-31T22:30:00.000Z',
      endsAt: '2026-11-01T05:00:00.000Z',
    });
    // Under the old rules this was 23:30Z to 08:00Z, after a fall-back on November 1.
    expect(byUid.get('local-after-dst-end')).toMatchObject({
      startsAt: '2026-11-02T22:30:00.000Z',
      endsAt: '2026-11-03T07:00:00.000Z',
    });
  });

  it('accepts Windows, quoted and vendor-prefixed zone names', () => {
    expect(byUid.get('windows-zone')).toMatchObject({ startsAt: '2026-11-04T23:00:00.000Z', endsAt: '2026-11-05T04:00:00.000Z' });
    expect(byUid.get('vendor-prefixed-zone')).toMatchObject({ startsAt: '2026-11-05T23:00:00.000Z', endsAt: '2026-11-06T04:30:00.000Z' });
  });

  it('treats floating and unrecognised zones as Edmonton time and counts the unknown zone', () => {
    expect(byUid.get('floating-time')?.startsAt).toBe('2026-11-06T23:00:00.000Z');
    expect(byUid.get('unknown-zone')?.startsAt).toBe('2026-11-07T23:00:00.000Z');
    expect(result.warnings.unknown_time_zone).toBe(1);
  });

  it('leaves the end empty when it is missing or not after the start', () => {
    expect(byUid.get('closing-no-end')?.endsAt).toBeNull();
    expect(byUid.get('end-before-start')?.endsAt).toBeNull();
  });

  it('synthesises a key for events without a UID', () => {
    expect(byUid.get('nouid:2026-11-09T23:00:00.000Z')?.startsAt).toBe('2026-11-09T23:00:00.000Z');
    expect(result.warnings.missing_uid).toBe(1);
  });

  it('skips all-day items, recurring rules and unparseable starts', () => {
    expect(byUid.has('all-day-note')).toBe(false);
    expect(byUid.has('weekly-repeat')).toBe(false);
    expect(byUid.has('garbage-start')).toBe(false);
    expect(result.warnings).toMatchObject({ all_day_skipped: 1, recurring_skipped: 1, invalid_event_skipped: 1 });
  });

  it('keys a moved instance by UID and RECURRENCE-ID', () => {
    expect(byUid.get('moved-instance#20261112T170000')?.startsAt).toBe('2026-11-13T00:00:00.000Z');
  });

  it('keeps the highest SEQUENCE when a UID repeats', () => {
    expect(byUid.get('revised')?.startsAt).toBe('2026-11-13T22:00:00.000Z');
    expect(result.warnings.duplicate_uid_replaced).toBe(1);
  });

  it('returns exactly the usable events', () => {
    expect(result.events).toHaveLength(11);
  });
});

describe('Edmonton TZID aliases', () => {
  it.each([
    'America/Edmonton',
    'America/Calgary',
    'Canada/Mountain',
    'Mountain Standard Time',
    'Mountain Daylight Time',
    'Mountain Time',
    'america/edmonton',
    '"America/Calgary"',
    '/synthetic.vendor/Canada/Mountain',
    '/synthetic.vendor/America/Calgary',
  ])('parses %s with Edmonton rules before and after the cutover', (tzid) => {
    expect(resolveTimeZone(tzid)).toBe('America/Edmonton');
    for (const [local, expected] of [
      ['20260201T003000', '2026-02-01T07:30:00.000Z'],
      ['20261101T015959', '2026-11-01T07:59:59.000Z'],
      ['20261101T020000', '2026-11-01T08:00:00.000Z'],
      ['20261102T003000', '2026-11-02T06:30:00.000Z'],
      ['20270101T003000', '2027-01-01T06:30:00.000Z'],
    ]) {
      const result = parseICalendar([
        'BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:synthetic-alias',
        `DTSTART;TZID=${tzid}:${local}`, 'END:VEVENT', 'END:VCALENDAR',
      ].join('\n'));
      expect(result.events[0]?.startsAt).toBe(expected);
      expect(result.warnings).toEqual({});
    }
  });

  it('does not apply Alberta rules to Denver or the fixed-offset Windows Arizona ID', () => {
    expect(resolveTimeZone('US/Mountain')).toBe('America/Denver');
    expect(resolveTimeZone('America/Denver')).toBe('America/Denver');
    expect(resolveTimeZone('US Mountain Standard Time')).toBeUndefined();
    const result = parseICalendar([
      'BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:synthetic-denver',
      'DTSTART;TZID=US/Mountain:20261102T003000', 'END:VEVENT', 'END:VCALENDAR',
    ].join('\n'));
    expect(result.events[0]?.startsAt).toBe('2026-11-02T07:30:00.000Z');
  });
});

describe('parseICalendar input checks', () => {
  it('rejects an HTML page such as an expired-link login screen', () => {
    expect(() => parseICalendar(fixture('login-page.html'))).toThrow(ICalendarError);
  });

  it('rejects a truncated calendar', () => {
    expect(() => parseICalendar('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:x\r\n')).toThrow(ICalendarError);
  });

  it('rejects excessive physical and unfolded line lengths', () => {
    const tooManyLines = ['BEGIN:VCALENDAR', ...Array.from({ length: 50_000 }, () => ''), 'END:VCALENDAR'].join('\n');
    expect(() => parseICalendar(tooManyLines)).toThrow(ICalendarError);

    const oversizedFoldedLine = [
      'BEGIN:VCALENDAR',
      `X-SYNTHETIC:${'x'.repeat(8_000)}`,
      ` ${'x'.repeat(200)}`,
      'END:VCALENDAR',
    ].join('\n');
    expect(() => parseICalendar(oversizedFoldedLine)).toThrow(ICalendarError);
  });

  it('accepts an empty calendar', () => {
    expect(parseICalendar('BEGIN:VCALENDAR\nVERSION:2.0\nEND:VCALENDAR\n').events).toEqual([]);
  });

  it('rejects unclosed or mismatched component blocks and trailing content after END:VCALENDAR', () => {
    const truncatedEvent = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:truncated-1',
      'DTSTART:20261023T223000Z',
      'END:VCALENDAR',
    ].join('\n');
    expect(() => parseICalendar(truncatedEvent)).toThrow(ICalendarError);

    const trailingEvent = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'END:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:trailing-1',
      'DTSTART:20261023T223000Z',
      'END:VEVENT',
    ].join('\n');
    expect(() => parseICalendar(trailingEvent)).toThrow(ICalendarError);
  });
});

describe('time zone and duration helpers', () => {
  it.each([
    ['America/Edmonton', 'America/Edmonton'],
    ['"America/Edmonton"', 'America/Edmonton'],
    ['Mountain Standard Time', 'America/Edmonton'],
    ['UTC', 'UTC'],
    ['Synthetic/Nowhere', undefined],
    ['/vendor/2005/America/Edmonton', 'America/Edmonton'],
    // The runtime's canonical spelling of this zone varies (ICU keeps the older name).
    [
      '/vendor/America/Argentina/Buenos_Aires',
      new Intl.DateTimeFormat('en-US', { timeZone: 'America/Argentina/Buenos_Aires' }).resolvedOptions().timeZone,
    ],
  ])('resolves %s', (tzid, zone) => {
    expect(resolveTimeZone(tzid)).toBe(zone);
  });

  it('rejects overlong and slash-heavy time zone identifiers', () => {
    expect(() => resolveTimeZone('x'.repeat(256))).toThrow(ICalendarError);
    expect(() => resolveTimeZone('/a/b/c/d/e/f/g/h/America/Edmonton')).toThrow(ICalendarError);
  });

  it.each([
    ['PT8H', 8 * 3_600_000],
    ['PT5H30M', 5.5 * 3_600_000],
    ['P1DT2H', 26 * 3_600_000],
    ['-PT1H', undefined],
    ['P', undefined],
    ['PT', undefined],
    ['8 hours', undefined],
  ])('parses duration %s', (value, expected) => {
    expect(parseDuration(value)).toBe(expected);
  });
});

describe('time zone cache bounds', () => {
  function feedWithZones(zones: string[], local = '20260201T003000'): string {
    return [
      'BEGIN:VCALENDAR',
      ...zones.flatMap((zone, index) => [
        'BEGIN:VEVENT', `UID:synthetic-zone-${index}`, `DTSTART;TZID=${zone}:${local}`, 'END:VEVENT',
      ]),
      'END:VCALENDAR',
    ].join('\n');
  }

  function caseVariants(zone: string, count: number): string[] {
    const letters = [...zone].flatMap((character, index) => (/[a-z]/i.test(character) ? [index] : []));
    return Array.from({ length: count }, (_, variant) => [...zone].map((character, index) => {
      const bit = letters.indexOf(index);
      return bit >= 0 && bit < 12 && (variant >> bit) % 2 === 1 ? character.toUpperCase() : character.toLowerCase();
    }).join(''));
  }

  it('canonicalises mixed-case zone names before they reach the cache', () => {
    expect(resolveTimeZone('AmErIcA/EdMoNtOn')).toBe('America/Edmonton');
    expect(resolveTimeZone('aMeRiCa/tOrOnTo')).toBe('America/Toronto');
    expect(resolveTimeZone('/synthetic.vendor/aMeRiCa/tOrOnTo')).toBe('America/Toronto');

    // Warm the two zones, then feed 600 differently-cased spellings of them.
    parseICalendar(feedWithZones(['America/Edmonton', 'America/Toronto']));
    const before = offsetFormatterCacheSize();
    const variants = [...caseVariants('AmErIcA/EdMoNtOn', 300), ...caseVariants('aMeRiCa/tOrOnTo', 300)];
    expect(new Set(variants).size).toBe(600);
    for (let start = 0; start < variants.length; start += MAX_TIME_ZONE_IDS_PER_FEED) {
      const result = parseICalendar(feedWithZones(variants.slice(start, start + MAX_TIME_ZONE_IDS_PER_FEED)));
      expect(result.warnings).toEqual({});
      expect(new Set(result.events.map((event) => event.startsAt))).toEqual(
        new Set(variants.slice(start, start + MAX_TIME_ZONE_IDS_PER_FEED).map((zone) => (
          zone.toLowerCase().endsWith('edmonton') ? '2026-02-01T07:30:00.000Z' : '2026-02-01T05:30:00.000Z'
        ))),
      );
    }
    expect(offsetFormatterCacheSize()).toBe(before);
  });

  it('never holds more than the formatter cap, whatever zones feeds name', () => {
    const zones = Intl.supportedValuesOf('timeZone');
    expect(zones.length).toBeGreaterThan(MAX_OFFSET_FORMATTERS * 2);
    for (let start = 0; start < zones.length; start += MAX_TIME_ZONE_IDS_PER_FEED) {
      parseICalendar(feedWithZones(zones.slice(start, start + MAX_TIME_ZONE_IDS_PER_FEED)));
      expect(offsetFormatterCacheSize()).toBeLessThanOrEqual(MAX_OFFSET_FORMATTERS);
    }
    expect(offsetFormatterCacheSize()).toBe(MAX_OFFSET_FORMATTERS);
    // An evicted zone still converts correctly.
    const result = parseICalendar(feedWithZones(['America/Toronto']));
    expect(result.events[0]?.startsAt).toBe('2026-02-01T05:30:00.000Z');
  });

  it('rejects a feed that names more distinct TZIDs than the per-feed cap', () => {
    const variants = caseVariants('AmErIcA/EdMoNtOn', MAX_TIME_ZONE_IDS_PER_FEED + 1);
    expect(parseICalendar(feedWithZones(variants.slice(0, MAX_TIME_ZONE_IDS_PER_FEED))).events)
      .toHaveLength(MAX_TIME_ZONE_IDS_PER_FEED);
    expect(() => parseICalendar(feedWithZones(variants))).toThrow(ICalendarError);
    // Repeating one TZID any number of times is fine.
    expect(parseICalendar(feedWithZones(Array.from({ length: 200 }, () => 'America/Edmonton'))).events).toHaveLength(200);
  });
});

describe('hostile feed budgets', () => {
  const vevent = (uid: string, start = '20261023T223000Z', extra: string[] = []) => [
    'BEGIN:VEVENT', `UID:${uid}`, `DTSTART:${start}`, ...extra, 'END:VEVENT',
  ];
  const calendar = (body: string[], newline = '\n') => ['BEGIN:VCALENDAR', ...body, 'END:VCALENDAR'].join(newline);
  const codeOf = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      return error instanceof ICalendarError ? error.code : 'unexpected';
    }
    return undefined;
  };

  it.each([['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']])(
    'rejects more than 50,000 %s newline fragments without splitting the whole text',
    (_name, newline) => {
      const split = vi.spyOn(String.prototype, 'split');
      try {
        expect(MAX_ICALENDAR_PHYSICAL_LINES).toBe(50_000);
        expect(codeOf(() => parseICalendar(`BEGIN:VCALENDAR${newline.repeat(1_000_000)}END:VCALENDAR`))).toBe('not_icalendar');
        expect(codeOf(() => parseICalendar(newline.repeat(50_001)))).toBe('not_icalendar');
        // Exactly at the cap is still read.
        const atCap = `BEGIN:VCALENDAR${newline.repeat(MAX_ICALENDAR_PHYSICAL_LINES - 1)}END:VCALENDAR`;
        expect(parseICalendar(atCap).events).toEqual([]);
        expect(codeOf(() => parseICalendar(`${atCap}${newline}`))).toBe('not_icalendar');
        expect(split.mock.calls.filter(([separator]) => separator instanceof RegExp)).toEqual([]);
      } finally {
        split.mockRestore();
      }
    },
  );

  it('reads the same events from LF, CRLF and CR feeds, with folding and a byte order mark', () => {
    const body = [
      ...vevent('synthetic-a'),
      'BEGIN:VEVENT', 'UID:synthetic-', ' b', 'DTSTART:2026', '\t1024T223000Z', '', 'END:VEVENT',
    ];
    const expected = [
      { uid: 'synthetic-a', startsAt: '2026-10-23T22:30:00.000Z' },
      { uid: 'synthetic-b', startsAt: '2026-10-24T22:30:00.000Z' },
    ];
    for (const newline of ['\n', '\r\n', '\r']) {
      for (const text of [calendar(body, newline), `\uFEFF${calendar(body, newline)}${newline}`]) {
        expect(parseICalendar(text).events.map(({ uid, startsAt }) => ({ uid, startsAt }))).toEqual(expected);
      }
    }
    expect(parseICalendar(calendar(body, '\n').replace('END:VEVENT\nBEGIN', 'END:VEVENT\r\n\rBEGIN')).events).toHaveLength(2);
  });

  it('rejects more than 2,000 duplicate VEVENTs before they are all parsed', () => {
    expect(MAX_RAW_VEVENTS).toBe(2_000);
    const duplicates = (count: number) => calendar(Array.from({ length: count }, () => vevent('synthetic-same')).flat());
    const result = parseICalendar(duplicates(MAX_RAW_VEVENTS));
    expect(result.events).toHaveLength(1);
    expect(result.warnings.duplicate_uid_replaced).toBe(MAX_RAW_VEVENTS - 1);
    expect(codeOf(() => parseICalendar(duplicates(MAX_RAW_VEVENTS + 1)))).toBe('not_icalendar');
  });

  it('counts out-of-window, invalid and recurring VEVENTs against the same cap', () => {
    const mixed = (count: number) => calendar(Array.from({ length: count }, (_, index) => {
      if (index % 3 === 0) {
        return vevent(`synthetic-old-${index}`, '19900101T000000Z');
      }
      if (index % 3 === 1) {
        return vevent(`synthetic-invalid-${index}`, 'not-a-date');
      }
      return vevent(`synthetic-recurring-${index}`, '20261023T223000Z', ['RRULE:FREQ=DAILY']);
    }).flat());
    expect(parseICalendar(mixed(MAX_RAW_VEVENTS)).events.length).toBeLessThan(MAX_RAW_VEVENTS);
    expect(codeOf(() => parseICalendar(mixed(MAX_RAW_VEVENTS + 1)))).toBe('not_icalendar');
    // The cap fires at the block's BEGIN line, before its properties are read.
    const unfinished = calendar([
      ...Array.from({ length: MAX_RAW_VEVENTS }, () => vevent('synthetic-same')).flat(), 'BEGIN:VEVENT',
    ]);
    expect(codeOf(() => parseICalendar(unfinished))).toBe('not_icalendar');
  });

  it('rejects an event with more than 64 properties, not counting nested components', () => {
    expect(MAX_EVENT_PROPERTIES).toBe(64);
    const padded = (count: number) => calendar(vevent(
      'synthetic-padded', '20261023T223000Z', Array.from({ length: count - 2 }, (_, index) => `X-SYNTHETIC-${index}:value`),
    ));
    expect(parseICalendar(padded(MAX_EVENT_PROPERTIES)).events).toHaveLength(1);
    expect(codeOf(() => parseICalendar(padded(MAX_EVENT_PROPERTIES + 1)))).toBe('not_icalendar');
    const alarms = Array.from({ length: 100 }, () => ['BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM']).flat();
    expect(parseICalendar(calendar(vevent('synthetic-alarms', '20261023T223000Z', alarms))).events).toHaveLength(1);
  });

  it('stops with deadline_exceeded when the deadline has already passed', () => {
    const now = vi.fn(() => 1_000);
    const text = calendar(vevent('synthetic-a'));
    expect(codeOf(() => parseICalendar(text, { deadlineMs: 1_000, now }))).toBe('deadline_exceeded');
    expect(now).toHaveBeenCalledTimes(1);
    expect(parseICalendar(text, { deadlineMs: 1_001, now }).events).toHaveLength(1);
    expect(parseICalendar(text).events).toHaveLength(1);
  });

  it('stops promptly when the deadline passes part-way through a large feed', () => {
    const body = Array.from({ length: MAX_RAW_VEVENTS }, (_, index) => vevent(`synthetic-${index}`)).flat();
    for (const expireAfter of [2, 5, 40]) {
      let checks = 0;
      const now = () => {
        checks += 1;
        return checks > expireAfter ? 20_000 : 0;
      };
      expect(codeOf(() => parseICalendar(calendar(body), { deadlineMs: 15_000, now }))).toBe('deadline_exceeded');
      // It stopped at the first check after the clock passed the deadline.
      expect(checks).toBe(expireAfter + 1);
    }
    // Blank lines carry no events, so only the line scanner can notice the deadline.
    let checks = 0;
    const blank = `BEGIN:VCALENDAR${'\n'.repeat(40_000)}END:VCALENDAR`;
    const now = () => {
      checks += 1;
      return checks > 3 ? 20_000 : 0;
    };
    expect(codeOf(() => parseICalendar(blank, { deadlineMs: 15_000, now }))).toBe('deadline_exceeded');
    expect(checks).toBe(4);
  });
});
