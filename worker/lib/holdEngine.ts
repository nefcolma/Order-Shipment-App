import { isBusinessDay } from "./holidays";
import { zonedMidnightToUtc, CENTRAL_TZ } from "./centralTime";

function addCalendarDay(dateKey: string): string {
  const [y, m, d] = dateKey.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

function subCalendarDay(dateKey: string): string {
  const [y, m, d] = dateKey.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

export function nextBusinessDay(dateKey: string): string {
  let d = addCalendarDay(dateKey);
  while (!isBusinessDay(d)) d = addCalendarDay(d);
  return d;
}

export function previousBusinessDay(dateKey: string): string {
  let d = subCalendarDay(dateKey);
  while (!isBusinessDay(d)) d = subCalendarDay(d);
  return d;
}

/**
 * saleEntryDateKey: "YYYY-MM-DD" (the CET Sale Entry date — canonical
 * hold-start field per spec §3, NOT Sale Date and NOT the upload date).
 * Mirrors the spec's pseudocode exactly: day zero = Sale Entry, count only
 * Mon-Fri non-federal-holiday days forward. A zero-day hold state can never
 * go negative (holdDays <= 0 returns the Sale Entry date itself).
 */
export function calculateReleaseDate(saleEntryDateKey: string, holdDays: number): string {
  if (holdDays <= 0) return saleEntryDateKey;

  let date = saleEntryDateKey;
  let counted = 0;
  while (counted < holdDays) {
    date = addCalendarDay(date);
    if (isBusinessDay(date)) counted += 1;
  }
  return date;
}

/**
 * The actual instant an order becomes eligible to ship: midnight Central
 * Time on the calculated release date. Zero-hold orders are still routed to
 * READY_TO_SHIP immediately at import time by the caller (spec: they don't
 * wait for midnight) — this instant is what the release-date *would* be,
 * used for display/sorting and as the trigger the midnight-release job
 * watches for positive-hold orders.
 */
export function eligibleShipAtInstant(saleEntryDateKey: string, holdDays: number): Date {
  const releaseDateKey = calculateReleaseDate(saleEntryDateKey, holdDays);
  return zonedMidnightToUtc(releaseDateKey, CENTRAL_TZ);
}

export interface HoldRuleLike {
  id: string;
  state: string;
  nominal_business_days: number;
  effective_from: string;
  effective_to: string | null;
  active: 0 | 1;
}

/**
 * Each order snapshots the rule applied at import time (spec §3: "a later
 * rule change must not recalculate existing orders") — this picks which
 * rule that snapshot should be, as of a given date, in case more than one
 * rule for a state is ever configured with overlapping effective ranges.
 */
export function pickEffectiveHoldRule<T extends HoldRuleLike>(
  rules: readonly T[],
  state: string,
  asOfDateKey: string,
): T | null {
  const candidates = rules.filter(
    (r) =>
      r.state === state &&
      r.active === 1 &&
      r.effective_from <= asOfDateKey &&
      (!r.effective_to || r.effective_to >= asOfDateKey),
  );
  if (candidates.length === 0) return null;
  return candidates.reduce((best, r) => (r.effective_from > best.effective_from ? r : best));
}
