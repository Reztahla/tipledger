/**
 * Alberta stopped changing its clocks in November 2026: from 2026-11-01 08:00 UTC
 * (02:00 local) it stays on UTC−6 all year. Time zone data from before the change
 * still moves America/Edmonton back to UTC−7, and many phones and browsers still
 * carry it, so instants from then on use a fixed UTC−6 zone. Earlier instants keep
 * America/Edmonton, where every version of the data agrees.
 *
 * supabase/functions/_shared/ical.ts and public.edmonton_local_time apply the same
 * rule on the server.
 */
export const ALBERTA_FIXED_FROM_MS = Date.UTC(2026, 10, 1, 8);

const FIXED_ZONE = 'Etc/GMT+6';
/** What current time zone data calls Alberta's year-round time. */
const FIXED_ZONE_NAME = 'MDT';

export type EdmontonFormat = {
  format: (date: Date) => string;
  formatToParts: (date: Date) => Intl.DateTimeFormatPart[];
};

/** An Intl.DateTimeFormat for Edmonton time that is right whatever time zone data the device carries. */
export function edmontonFormat(options: Omit<Intl.DateTimeFormatOptions, 'timeZone'>, locale = 'en-CA'): EdmontonFormat {
  const zoned = new Intl.DateTimeFormat(locale, { ...options, timeZone: 'America/Edmonton' });
  const fixed = new Intl.DateTimeFormat(locale, { ...options, timeZone: FIXED_ZONE });
  function formatToParts(date: Date): Intl.DateTimeFormatPart[] {
    if (!(date.getTime() >= ALBERTA_FIXED_FROM_MS)) {
      return zoned.formatToParts(date);
    }
    return fixed.formatToParts(date).map((part) => (
      part.type === 'timeZoneName' ? { ...part, value: FIXED_ZONE_NAME } : part
    ));
  }
  return {
    format: (date) => formatToParts(date).map((part) => part.value).join(''),
    formatToParts,
  };
}

const EDMONTON_DATE = edmontonFormat({ year: 'numeric', month: '2-digit', day: '2-digit' });

/** Today's plain date in the household reporting time zone. */
export function edmontonToday(now = new Date()): string {
  const parts = EDMONTON_DATE.formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((value) => value.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}
