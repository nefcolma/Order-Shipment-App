import { isBusinessDay } from "./holidays";
import { zonedMidnightToUtc, CENTRAL_TZ } from "./centralTime";

/**
 * Placeholder `eligible_ship_at` for an order parked on
 * `pending_hold_rule_state` (its state has no active hold rule yet, so
 * there's no real release date to compute) — deliberately a date far
 * enough out that it can never satisfy the midnight release Cron's own
 * `eligible_ship_at <= now` check on its own. Not the only safeguard
 * (holdRelease.ts also excludes `pending_hold_rule_state IS NOT NULL`
 * directly), but a real, inspectable value rather than something that
 * merely happens to be far away today and could theoretically drift
 * closer over centuries of uptime this app will never see.
 */
export const PENDING_HOLD_RULE_ELIGIBLE_SHIP_AT = "9999-12-31T00:00:00.000Z";

/**
 * Placeholder hold period given to a state that shows up with no rule
 * configured yet (2026-09-01, CET import; reused 2026-09-08 by the manual
 * "Add Order" endpoint via ensureActiveHoldRuleForState in
 * worker/routes/admin/holdRules.ts). Deliberately 1, not 0: it keeps
 * those orders ON_HOLD (visibly awaiting a real decision) rather than
 * releasing them to ship the same day, while still letting the action
 * that triggered it complete without an admin in the loop. Moved here
 * (was a local const in imports.ts) so both call sites read one number.
 */
export const DEFAULT_AUTO_HOLD_BUSINESS_DAYS = 1;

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
 * The date a hold period counts forward from: the customer's **Order Date**
 * (CET "Sale Date"), falling back to Sale Entry only when Sale Date is
 * absent (Sale Entry is NOT NULL at the DB layer; Sale Date is nullable).
 *
 * **Changed 2026-09-10 from Sale Entry to Order Date**, on explicit
 * instruction. Staff batch-enter a whole day's worth of orders into CET
 * a few days *after* the customers actually placed them, so every order in
 * one entry batch shared a single Sale Entry date and — under the old rule
 * — landed on the exact same Expected Ship Date regardless of when it was
 * really ordered. The owner's rule: "si los pedidos no se realizaron el
 * mismo día, deben estar programados para días distintos." This supersedes
 * the earlier spec §3 "Sale Entry, not Sale Date" choice. Existing ON_HOLD
 * OPERATIONAL orders were recalculated once at the same time (a read-only
 * check first confirmed none would be released retroactively early — every
 * one only moved a few days *earlier*, since Sale Date <= Sale Entry).
 */
export function resolveHoldStartDateKey(order: { sale_date: string | null; sale_entry_date: string }): string {
  return order.sale_date ?? order.sale_entry_date;
}

/**
 * holdStartDateKey: "YYYY-MM-DD" — the Order Date (CET "Sale Date"), see
 * resolveHoldStartDateKey above. Day zero = that date, counting
 * **calendar** days forward. A zero-day hold state can never go negative
 * (holdDays <= 0 returns the start date itself).
 *
 * **Changed 2026-09-02 from business days to calendar days**, on explicit
 * instruction ("los días de espera deben incluir los fines de semana y
 * festivos... el máximo tiempo de espera es de 23"). Previously this
 * counted only Mon-Fri non-federal-holiday days, so a 23-day rule really
 * meant ~33 calendar days and the dashboard showed waits of 30+ — which is
 * what prompted the change. Flagged to the user at the time that this
 * *shortens* every hold by roughly ten days, and that if a state's legal
 * waiting period is defined in business days this would release orders
 * early; they confirmed the intended rule is calendar days.
 *
 * Note the release date can now land on a weekend or holiday. That's
 * deliberate: the hold is the legally-mandated wait, and the order simply
 * becomes eligible then — staff still ship on their own working days. The
 * ±1-day admin override (nextBusinessDay/previousBusinessDay below) is
 * unchanged and still snaps to real working days, since that one is about
 * picking a day someone will actually be there to ship on.
 */
export function calculateReleaseDate(holdStartDateKey: string, holdDays: number): string {
  if (holdDays <= 0) return holdStartDateKey;

  let date = holdStartDateKey;
  for (let counted = 0; counted < holdDays; counted += 1) {
    date = addCalendarDay(date);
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
export function eligibleShipAtInstant(holdStartDateKey: string, holdDays: number): Date {
  const releaseDateKey = calculateReleaseDate(holdStartDateKey, holdDays);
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

export interface HoldOutcome {
  holdDays: number;
  eligibleShipAt: string;
  orderStatus: "HISTORICAL_UNRECONCILED" | "ON_HOLD" | "READY_TO_SHIP";
  queueEnteredAt: string | null;
  pendingHoldRuleState: string | null;
}

/**
 * The same 3-way branch worker/routes/imports.ts's CET-import handler
 * always computed inline, extracted 2026-09-08 so the manual "Add Order"
 * endpoint (worker/routes/orders.ts) can share it instead of a third
 * independent reimplementation — this app has had two real bugs already
 * from duplicated matching/candidate logic quietly drifting apart, and
 * this calculation is compliance-critical (state-mandated hold periods),
 * so it's worth the extra care.
 *
 * Pure: takes the already-resolved rule (or null) rather than looking one
 * up itself — the caller owns finding/creating that (see
 * ensureActiveHoldRuleForState in worker/routes/admin/holdRules.ts, and
 * pickEffectiveHoldRule above for picking among an already-loaded set).
 *
 * Branches, in order (matches the original inline logic exactly):
 * 1. HISTORICAL_BACKFILL never computes a real hold — always
 *    HISTORICAL_UNRECONCILED, holdDays 0.
 * 2. No active rule for the state yet — parked ON_HOLD with
 *    pendingHoldRuleState set and the far-future placeholder instant
 *    (PENDING_HOLD_RULE_ELIGIBLE_SHIP_AT above), so it can never be
 *    auto-released before a real rule exists.
 * 3. A real rule applies — holdDays 0 goes straight to READY_TO_SHIP
 *    (queueEnteredAt = nowIso); anything higher is ON_HOLD.
 */
export function computeHoldOutcome(params: {
  importMode: "OPERATIONAL" | "HISTORICAL_BACKFILL";
  hasActiveRule: boolean;
  rule: { id: string; nominal_business_days: number } | null;
  state: string;
  /**
   * The Order Date (CET "Sale Date"), YYYY-MM-DD — see resolveHoldStartDateKey.
   * Callers pass `order.sale_date ?? order.sale_entry_date` so a null Sale
   * Date still has a start to count from.
   */
  holdStartDateKey: string;
  nowIso: string;
}): HoldOutcome {
  const { importMode, hasActiveRule, rule, state, holdStartDateKey, nowIso } = params;

  if (importMode === "HISTORICAL_BACKFILL") {
    const holdDays = 0;
    return {
      holdDays,
      eligibleShipAt: eligibleShipAtInstant(holdStartDateKey, holdDays).toISOString(),
      orderStatus: "HISTORICAL_UNRECONCILED",
      queueEnteredAt: null,
      pendingHoldRuleState: null,
    };
  }

  if (!hasActiveRule) {
    return {
      holdDays: 0,
      eligibleShipAt: PENDING_HOLD_RULE_ELIGIBLE_SHIP_AT,
      orderStatus: "ON_HOLD",
      queueEnteredAt: null,
      pendingHoldRuleState: state,
    };
  }

  const holdDays = rule?.nominal_business_days ?? 0;
  const eligibleShipAt = eligibleShipAtInstant(holdStartDateKey, holdDays).toISOString();
  if (holdDays <= 0) {
    return { holdDays, eligibleShipAt, orderStatus: "READY_TO_SHIP", queueEnteredAt: nowIso, pendingHoldRuleState: null };
  }
  return { holdDays, eligibleShipAt, orderStatus: "ON_HOLD", queueEnteredAt: null, pendingHoldRuleState: null };
}
