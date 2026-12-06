/**
 * The office's calendar date.
 *
 * Every rule that speaks in days — an expiry, a report window, «today's» collection — means the day on
 * the wall in the office, not the server's UTC day. Cairo is two hours ahead, so a stocktake filed at
 * 01:30 belonged to yesterday by UTC and would expire a lot a day early.
 *
 * The timezone comes from configuration and is validated at startup, so a bad value here means the
 * process was assembled wrongly rather than that a request was odd: falling back silently to UTC
 * would file records under the wrong day for as long as nobody noticed.
 */
export function officeToday(timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date());
}

/**
 * Is `YYYY-MM-DD` a date that exists?
 *
 * The regex `/^\d{4}-\d{2}-\d{2}$/` checks the shape and nothing else, so `2026-02-30` passed
 * every check in the server. It is not February 30th — `Date.parse` rolls it to March 2nd — which
 * means an expiry date typed a month short became a real date a month late, and the expiry alert
 * fired on the wrong day. The regex is right; it was never the whole question.
 *
 * Round-trip instead of parsing: format the parsed value back and require the same string. A
 * rolled-over date comes back different, so it is rejected. Date.UTC is used so no timezone can
 * move a date-only value across midnight.
 */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  return utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day;
}
