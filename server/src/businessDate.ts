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
