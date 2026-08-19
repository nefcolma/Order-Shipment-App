export const CENTRAL_TZ = "America/Chicago";

function getTimeZoneOffsetMinutes(timeZone: string, date: Date): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts: Record<string, string> = {};
  for (const part of dtf.formatToParts(date)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return (asUtc - date.getTime()) / 60_000;
}

/**
 * Returns the UTC instant corresponding to local midnight of `dateKey`
 * ("YYYY-MM-DD") in `timeZone`. Handles DST transitions with a fixed-point
 * correction: the naive offset lookup is evaluated at UTC midnight, which can
 * land on the wrong side of a transition, so we re-check once at the
 * corrected instant.
 */
export function zonedMidnightToUtc(dateKey: string, timeZone: string = CENTRAL_TZ): Date {
  const [y, m, d] = dateKey.split("-").map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d, 0, 0, 0);
  const offset1 = getTimeZoneOffsetMinutes(timeZone, new Date(guess));
  let instant = guess - offset1 * 60_000;
  const offset2 = getTimeZoneOffsetMinutes(timeZone, new Date(instant));
  if (offset2 !== offset1) {
    instant = guess - offset2 * 60_000;
  }
  return new Date(instant);
}

/** Returns "YYYY-MM-DD" for the given instant as observed in `timeZone`. */
export function dateKeyInZone(instant: Date, timeZone: string = CENTRAL_TZ): string {
  const dtf = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  // en-CA formats as YYYY-MM-DD
  return dtf.format(instant);
}

/** Today's calendar date as observed in Central Time. */
export function currentCentralDateKey(): string {
  return dateKeyInZone(new Date(), CENTRAL_TZ);
}
