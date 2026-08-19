/**
 * US federal holiday calendar (11 holidays/year), including the Saturday/
 * Sunday "observed" shift for fixed-date holidays. Pure calendar-date math
 * (UTC-anchored Date objects used only as a calendar calculator, not as real
 * instants) — deliberately timezone-independent, since a holiday is a
 * calendar-date concept. Business-day / hold-period math should use these
 * date keys; converting a release date to an actual instant (midnight
 * Central) is handled separately in `centralTime.ts`.
 */

function nthWeekdayOfMonth(year: number, month: number, weekday: number, n: number): Date {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const firstWeekday = first.getUTCDay();
  const offset = (weekday - firstWeekday + 7) % 7;
  const day = 1 + offset + (n - 1) * 7;
  return new Date(Date.UTC(year, month - 1, day));
}

function lastWeekdayOfMonth(year: number, month: number, weekday: number): Date {
  const lastDayOfMonth = new Date(Date.UTC(year, month, 0));
  const lastWeekday = lastDayOfMonth.getUTCDay();
  const offset = (lastWeekday - weekday + 7) % 7;
  const day = lastDayOfMonth.getUTCDate() - offset;
  return new Date(Date.UTC(year, month - 1, day));
}

/** Saturday -> preceding Friday, Sunday -> following Monday. Can cross a year boundary. */
function observed(date: Date): Date {
  const day = date.getUTCDay();
  if (day === SATURDAY) {
    const d = new Date(date);
    d.setUTCDate(d.getUTCDate() - 1);
    return d;
  }
  if (day === SUNDAY) {
    const d = new Date(date);
    d.setUTCDate(d.getUTCDate() + 1);
    return d;
  }
  return date;
}

function toKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

const SUNDAY = 0;
const MONDAY = 1;
const THURSDAY = 4;
const SATURDAY = 6;

const cache = new Map<number, Set<string>>();

export function federalHolidaysForYear(year: number): Set<string> {
  const cached = cache.get(year);
  if (cached) return cached;

  // Fixed-date holidays contribute BOTH their nominal calendar date and their
  // observed (shifted) date when the two differ. isFederalHoliday("2026-07-04")
  // should still be true even though the non-working day is actually
  // 2026-07-03 — isBusinessDay() only cares about the observed date (the
  // nominal Saturday/Sunday is already excluded by the weekend check), but a
  // general-purpose "is this a named holiday" query would be surprising
  // otherwise.
  const fixedDates: Date[] = [
    new Date(Date.UTC(year, 0, 1)), // New Year's Day
    new Date(Date.UTC(year, 5, 19)), // Juneteenth
    new Date(Date.UTC(year, 6, 4)), // Independence Day
    new Date(Date.UTC(year, 10, 11)), // Veterans Day
    new Date(Date.UTC(year, 11, 25)), // Christmas Day
  ];

  const dates: Date[] = [
    ...fixedDates,
    ...fixedDates.map(observed),
    nthWeekdayOfMonth(year, 1, MONDAY, 3), // MLK Day
    nthWeekdayOfMonth(year, 2, MONDAY, 3), // Washington's Birthday
    lastWeekdayOfMonth(year, 5, MONDAY), // Memorial Day
    nthWeekdayOfMonth(year, 9, MONDAY, 1), // Labor Day
    nthWeekdayOfMonth(year, 10, MONDAY, 2), // Columbus Day
    nthWeekdayOfMonth(year, 11, THURSDAY, 4), // Thanksgiving
  ];

  const set = new Set(dates.map(toKey));
  cache.set(year, set);
  return set;
}

/**
 * dateKey: "YYYY-MM-DD". Handles the one case that crosses a year boundary:
 * when Jan 1 of `year+1` is a Saturday, New Year's Day is observed on
 * Dec 31 of `year` — which `federalHolidaysForYear(year)` alone won't
 * contain, since that date is only ever produced while computing
 * `year + 1`'s holiday set.
 */
export function isFederalHoliday(dateKey: string): boolean {
  const year = Number(dateKey.slice(0, 4));
  if (federalHolidaysForYear(year).has(dateKey)) return true;
  if (dateKey.endsWith("-12-31") && federalHolidaysForYear(year + 1).has(dateKey)) return true;
  return false;
}

/** Monday-Friday and not an observed federal holiday. */
export function isBusinessDay(dateKey: string): boolean {
  const [y, m, d] = dateKey.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  const dow = date.getUTCDay();
  if (dow === SUNDAY || dow === SATURDAY) return false;
  return !isFederalHoliday(dateKey);
}
