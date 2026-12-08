import { ODOO_SYNC_LOCK_JOB } from "../lib/odooSyncLock";
import { Hono } from "hono";
import type { Kysely } from "kysely";
import { getDb } from "../db/client";
import { currentCentralDateKey, zonedMidnightToUtc } from "../lib/centralTime";
import { requireAuth, type AppEnv } from "../middleware/auth";
import type { Database } from "../db/types";
import { shipToName } from "./shipmentsDashboard";

export const dashboardRoutes = new Hono<AppEnv>();
dashboardRoutes.use("*", requireAuth);

const PENDING_STATUSES = ["ON_HOLD", "READY_TO_SHIP", "BATCHED", "LABEL_CREATED"] as const;
const SHIPPED_STATUSES = ["IN_TRANSIT", "DELIVERED", "DELIVERY_EXCEPTION", "ADDRESS_CHANGE_REQUIRED", "RETURN_TO_SENDER"] as const;

// 2026-09-15, explicit user choice (AskUserQuestion): there's no structured
// "item type" field anywhere in this schema — every order carries the same
// fixed urn product line on its generated report regardless of what's
// actually inside the box, and a non-urn shipment (a memorial book, a
// medallion/pendant) is only ever noted as free text in Remarks/Special
// Comments (e.g. "1 BOOK" — see the Sarah Loriver book/urn split-shipment
// case elsewhere in this app's history). So "urns shipped" is approximated
// as "every shipped order EXCEPT one whose Remarks mentions a book or
// medallion" — a best-effort keyword match, not a guaranteed-accurate count,
// per the user's own explicit choice of speed over building a real
// structured field that historical orders wouldn't have anyway.
const NON_URN_REMARK_KEYWORDS = ["book", "libro", "medallion", "medallón"];
function isNonUrnItem(specialComments: string | null): boolean {
  if (!specialComments) return false;
  const lower = specialComments.toLowerCase();
  return NON_URN_REMARK_KEYWORDS.some((kw) => lower.includes(kw));
}

export const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function daysBetweenDateKeys(fromKey: string, toKey: string): number {
  const toUtc = (k: string) => {
    const [y, m, d] = k.split("-").map(Number) as [number, number, number];
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toUtc(toKey) - toUtc(fromKey)) / 86_400_000);
}

function addDaysToDateKey(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

// Extracted so the read-only Smart Access realm (worker/routes/smartAccess.ts)
// can show the exact same Home data staff see, without duplicating this
// query logic in a second place where it could silently drift out of sync
// (the same bug class that hit the EasyPost auto-link candidate queries).
export async function buildDashboardPayload(db: Kysely<Database>) {
  const todayKey = currentCentralDateKey();
  const yearStart = `${todayKey.slice(0, 4)}-01-01T00:00:00.000Z`;

  // Area 1: orders received but not shipped (spec §10.1). Includes
  // HISTORICAL_BACKFILL orders (the Masterlist Backfill importer) as well
  // as OPERATIONAL ones — these are real, currently-actionable orders
  // (mostly READY_TO_SHIP) regardless of which import path brought them
  // in, and excluding them here made this card silently undercount by
  // hundreds of real orders once the backfill landed (caught 2026-08-26).
  const notShippedRows = await db
    .selectFrom("orders")
    .select([
      "contract_number",
      "shipping_recipient_name",
      "category",
      "order_status",
      "sale_date",
      "sale_entry_date",
      "eligible_ship_at",
    ])
    .where("import_mode", "in", ["OPERATIONAL", "HISTORICAL_BACKFILL"])
    .where("order_status", "in", [...PENDING_STATUSES])
    .where("deleted_at", "is", null)
    .execute();

  // 2026-12-01: the age used to come from orders.created_at — the moment the row was loaded into the app, so every
  // Masterlist-backfilled order looked ~100 days old whatever its real date. It now uses the customer's Order Date
  // (the same date the hold is counted from), and the card names the oldest and the newest order it counts.
  const notShippedByStatus: Record<string, number> = {};
  let oldest: (typeof notShippedRows)[number] | null = null;
  let newest: (typeof notShippedRows)[number] | null = null;
  const orderDateOf = (r: (typeof notShippedRows)[number]) => r.sale_date ?? r.sale_entry_date;
  for (const r of notShippedRows) {
    notShippedByStatus[r.order_status] = (notShippedByStatus[r.order_status] ?? 0) + 1;
    const d = orderDateOf(r);
    if (!d) continue;
    if (!oldest || d < orderDateOf(oldest)!) oldest = r;
    if (!newest || d > orderDateOf(newest)!) newest = r;
  }
  const describe = (r: (typeof notShippedRows)[number] | null) => {
    if (!r) return null;
    const orderDate = orderDateOf(r)!.slice(0, 10);
    const ageDays = daysBetweenDateKeys(orderDate, todayKey);
    return {
      contractNumber: r.contract_number,
      name: shipToName(r),
      status: r.order_status,
      orderDate,
      ageDays,
      // The far-future placeholder of an order still waiting for its state's hold rule is not a real date.
      expectedShipDate: r.eligible_ship_at && !r.eligible_ship_at.startsWith("9999") ? r.eligible_ship_at.slice(0, 10) : null,
    };
  };
  const oldestOrder = describe(oldest);
  const newestOrder = describe(newest);

  // Area 2: orders shipped year to date (spec §10.2), plus a "last 15 days"
  // alternate view added 2026-09-09. Fixed the same day: this card was
  // undercounting by over 9,900 real shipments — it was OPERATIONAL-only,
  // which excludes essentially the entire Masterlist Backfill (~9,940 real
  // shipments, confirmed against production). That earlier design assumed
  // widening the import_mode filter alone "wouldn't change anything" since
  // backfilled shipments never populate shipped_at — true, but the actual
  // fix is to also fall back to label_created_at (which the backfill DOES
  // populate) as the effective ship date for those rows, not to leave them
  // excluded. Confirmed against real production: 100% of shipments' real
  // effective dates (shipped_at, or label_created_at when that's null) fall
  // in 2026, so this correctly reads as ~10,247 today instead of 289.
  //
  // 2026-10-15: "Last 7 days" added next to "Last 15 days", and BOTH are now
  // calendar-day windows in Central time (today plus the previous N-1 days,
  // from Central midnight) instead of "now minus N x 24h". The rolling version
  // moved with the time of day, so it could never be matched against a count a
  // person makes by looking at calendar days (e.g. logistics' weekly total).
  // It also matches how the custom-range endpoint below already works.
  const last7StartKey = addDaysToDateKey(todayKey, -6);
  const last15StartKey = addDaysToDateKey(todayKey, -14);
  const last7Start = zonedMidnightToUtc(last7StartKey).toISOString();
  const last15Start = zonedMidnightToUtc(last15StartKey).toISOString();

  // One query covers both views (YTD + last-15-days), same as before. No
  // date WHERE clause on the query itself now — a backfilled row's real
  // shipped_at is null, so filtering "shipped_at >= X" in SQL would just
  // silently re-exclude exactly the rows this fix is restoring; the whole
  // table (~10,300 rows) is fetched and both views are computed from the
  // effective date in JS instead. This only runs on a cache-miss (see
  // getCachedDashboardPayload's 10-minute TTL below), so the extra rows
  // read are negligible under Workers Paid.
  const LAST_14_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
  const fourteenDaysAgo = new Date(Date.now() - LAST_14_DAYS_MS).toISOString();

  const shippedRows = await db
    .selectFrom("shipments")
    .innerJoin("orders", "orders.id", "shipments.order_id")
    .select(["shipments.shipped_at", "shipments.label_created_at", "shipments.remarks", "orders.special_comments"])
    .where("orders.import_mode", "in", ["OPERATIONAL", "HISTORICAL_BACKFILL"])
    .where("orders.deleted_at", "is", null)
    .execute();

  const monthlyTrend: Record<string, number> = {};
  let shippedYtdTotal = 0;
  let shippedLast15DaysTotal = 0;
  let shippedLast7DaysTotal = 0;
  let urnsShippedLast14DaysTotal = 0;
  for (const r of shippedRows) {
    const effectiveDate = r.shipped_at ?? r.label_created_at;
    if (!effectiveDate) continue;
    if (effectiveDate >= yearStart) {
      shippedYtdTotal += 1;
      const month = effectiveDate.slice(0, 7);
      monthlyTrend[month] = (monthlyTrend[month] ?? 0) + 1;
    }
    if (effectiveDate >= last15Start) shippedLast15DaysTotal += 1;
    if (effectiveDate >= last7Start) shippedLast7DaysTotal += 1;
    if (effectiveDate >= fourteenDaysAgo && !isNonUrnItem(r.remarks ?? r.special_comments)) urnsShippedLast14DaysTotal += 1;
  }

  // Area 3: state breakdown (spec §10.3). Same reasoning as Area 1 above —
  // includes HISTORICAL_BACKFILL orders too, since excluding them left 23
  // of the 30 real states in production entirely missing from this
  // breakdown (only the 7 states with OPERATIONAL orders showed up).
  const stateRows = await db
    .selectFrom("orders")
    .select(["state", "order_status"])
    .where("import_mode", "in", ["OPERATIONAL", "HISTORICAL_BACKFILL"])
    .where("deleted_at", "is", null)
    .execute();

  const byState: Record<string, { received: number; pending: number; shipped: number }> = {};
  for (const r of stateRows) {
    byState[r.state] ??= { received: 0, pending: 0, shipped: 0 };
    const bucket = byState[r.state]!;
    bucket.received += 1;
    if ((PENDING_STATUSES as readonly string[]).includes(r.order_status)) bucket.pending += 1;
    else if ((SHIPPED_STATUSES as readonly string[]).includes(r.order_status)) bucket.shipped += 1;
  }

  // Area 4: top 5 possible errors (spec §10.4) — never invent findings; if
  // fewer than 5 valid OPEN anomalies exist, show fewer.
  const topAnomalies = await db
    .selectFrom("anomalies")
    .selectAll()
    .where("status", "=", "OPEN")
    .orderBy("severity", "desc")
    .orderBy("last_detected_at", "desc")
    .limit(5)
    .execute();

  // Data freshness (spec §9)
  const [lastCetUpload, jobRuns] = await Promise.all([
    db
      .selectFrom("import_batches")
      .select("uploaded_at")
      .where("import_mode", "=", "OPERATIONAL")
      .orderBy("uploaded_at", "desc")
      .executeTakeFirst(),
    db.selectFrom("job_runs").selectAll().where("job_name", "!=", ODOO_SYNC_LOCK_JOB).execute(),
  ]);

  // Supports the manual tracking-number-entry workflow (Shipments
  // Dashboard's Shipped tab) — surfaces how many shipments still need one.
  const awaitingTrackingNumber = await db
    .selectFrom("shipments")
    .select(({ fn }) => fn.countAll<number>().as("count"))
    .where("tracking_number", "is", null)
    .executeTakeFirst();

  return {
    receivedNotShipped: {
      total: notShippedRows.length,
      oldestAgeDays: oldestOrder?.ageDays ?? null,
      oldestOrder,
      newestOrder,
      byStatus: notShippedByStatus,
    },
    shippedYtd: {
      total: shippedYtdTotal,
      monthlyTrend,
    },
    // Alternate view for the same card's dropdown — computed alongside
    // YTD above from the same query, not a separate fetch, so switching
    // the dropdown is instant with no extra network round trip.
    shippedLast15Days: {
      total: shippedLast15DaysTotal,
      sinceDateKey: last15StartKey,
    },
    shippedLast7Days: {
      total: shippedLast7DaysTotal,
      sinceDateKey: last7StartKey,
    },
    // Best-effort urn-only count — see isNonUrnItem's own doc comment for
    // why this can't be an exact figure with today's data.
    urnsShippedLast14Days: {
      total: urnsShippedLast14DaysTotal,
      sinceDateKey: fourteenDaysAgo.slice(0, 10),
    },
    stateBreakdown: byState,
    topAnomalies,
    awaitingTrackingNumber: awaitingTrackingNumber?.count ?? 0,
    dataFreshness: {
      lastCetUpload: lastCetUpload?.uploaded_at ?? null,
      jobs: jobRuns,
    },
  };
}

/**
 * "Urns shipped" for an arbitrary staff-chosen date range (2026-09-30
 * request) — the same effective-date (shipped_at, falling back to
 * label_created_at) and book/medallion-keyword logic as the "last 14 days"
 * KPI above, just parameterized instead of fixed. Deliberately its own
 * on-demand, **uncached** query rather than folded into the 10-minute
 * dashboard cache above: a custom range is arbitrary and staff-chosen, so
 * there's no fixed set of ranges to precompute, and this only runs when
 * someone actually asks for one (unlike the cache's own fixed KPIs, which
 * are always shown and therefore worth caching). Exported so both the
 * staff route below and the read-only Smart Access mirror
 * (worker/routes/smartAccess.ts) call this one implementation, rather than
 * each re-deriving the same date-range/effective-date logic separately —
 * the same "duplicated query logic drifts apart" bug class this app has
 * been bitten by more than once (see the EasyPost auto-link candidate
 * queries).
 */
export async function computeUrnsShippedInRange(db: Kysely<Database>, startDateKey: string, endDateKey: string) {
  const startInstant = zonedMidnightToUtc(startDateKey).toISOString();
  const endExclusiveInstant = zonedMidnightToUtc(addDaysToDateKey(endDateKey, 1)).toISOString();

  const rows = await db
    .selectFrom("shipments")
    .innerJoin("orders", "orders.id", "shipments.order_id")
    .select(["shipments.shipped_at", "shipments.label_created_at", "shipments.remarks", "orders.special_comments"])
    .where("orders.import_mode", "in", ["OPERATIONAL", "HISTORICAL_BACKFILL"])
    .where("orders.deleted_at", "is", null)
    .where((eb) =>
      eb.or([
        eb.and([
          eb("shipments.shipped_at", "is not", null),
          eb("shipments.shipped_at", ">=", startInstant),
          eb("shipments.shipped_at", "<", endExclusiveInstant),
        ]),
        eb.and([
          eb("shipments.shipped_at", "is", null),
          eb("shipments.label_created_at", ">=", startInstant),
          eb("shipments.label_created_at", "<", endExclusiveInstant),
        ]),
      ]),
    )
    .execute();

  let total = 0;
  let urnsTotal = 0;
  for (const r of rows) {
    total += 1;
    // A package's own note wins ("2 BOOKS" on a re-send), else the order's.
    if (!isNonUrnItem(r.remarks ?? r.special_comments)) urnsTotal += 1;
  }

  return { startDateKey, endDateKey, total, urnsTotal };
}

/**
 * How stale the cached Home summary is allowed to get before the next
 * request recomputes it. 10 minutes, per explicit user choice — this is a
 * summary panel, not an operational list, so minutes-old counts are fine.
 */
const DASHBOARD_CACHE_TTL_MS = 10 * 60 * 1000;

/** Single-row cache; the id is fixed since there is only ever one summary. */
const DASHBOARD_CACHE_ID = "home";

/**
 * Home's five aggregate queries cost ~41,500 D1 rows_read *per load*
 * against real production data (10,484 orders / ~9,840 shipments) — enough
 * that roughly 120 views exhaust the free tier's 5,000,000/day budget and
 * every read-incurring query app-wide starts failing (which is exactly what
 * happened on 2026-09-01, including logins). Serving the page from a cached
 * JSON row turns that into **1 rows_read** on a cache hit.
 *
 * Deliberately **lazy** rather than refreshed by the existing 15-minute
 * Cron, even though a scheduled refresh was the original plan: recomputing
 * on a fixed clock costs 96 x 41,500 = ~4,000,000 rows_read per day (or
 * ~6,000,000 at the 10-minute cadence that was asked for) whether or not
 * anybody ever opens the page — more than the entire daily budget, i.e.
 * strictly worse than having no cache at all. Recomputing on demand caps
 * the cost at real usage: at most one recompute per TTL window, and none
 * at all overnight.
 *
 * A recompute failure never breaks the page — the stale payload is served
 * instead, and a completely cold cache falls through to computing directly.
 */
export async function getCachedDashboardPayload(db: Kysely<Database>) {
  const cached = await db
    .selectFrom("dashboard_cache")
    .select(["payload", "computed_at"])
    .where("id", "=", DASHBOARD_CACHE_ID)
    .executeTakeFirst();

  const isFresh = cached && Date.now() - new Date(cached.computed_at).getTime() < DASHBOARD_CACHE_TTL_MS;
  if (cached && isFresh) return JSON.parse(cached.payload);

  try {
    const payload = await buildDashboardPayload(db);
    const now = new Date().toISOString();
    // Two concurrent requests can both land here and both recompute; the
    // write is an idempotent upsert of the same shape, so the race is
    // harmless (worst case one extra recompute, never a wrong answer).
    await db
      .insertInto("dashboard_cache")
      .values({ id: DASHBOARD_CACHE_ID, payload: JSON.stringify(payload), computed_at: now })
      .onConflict((oc) => oc.column("id").doUpdateSet({ payload: JSON.stringify(payload), computed_at: now }))
      .execute();
    return payload;
  } catch (err) {
    // Serving a stale summary beats failing the page outright — and this is
    // the specific case that matters, since the most likely reason a
    // recompute throws is the daily rows_read limit this cache exists to
    // avoid hitting.
    if (cached) return JSON.parse(cached.payload);
    throw err;
  }
}

dashboardRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  return c.json(await getCachedDashboardPayload(db));
});

dashboardRoutes.get("/urns-shipped", async (c) => {
  const start = c.req.query("start");
  const end = c.req.query("end");
  if (!start || !end || !DATE_KEY_RE.test(start) || !DATE_KEY_RE.test(end)) {
    return c.json({ error: "INVALID_INPUT", message: "start and end query params (YYYY-MM-DD) are required." }, 400);
  }
  if (start > end) {
    return c.json({ error: "INVALID_INPUT", message: "start must not be after end." }, 400);
  }
  const db = getDb(c.env.DB);
  return c.json(await computeUrnsShippedInRange(db, start, end));
});
