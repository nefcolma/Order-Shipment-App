import { Hono } from "hono";
import type { Context } from "hono";
import { sql, type Kysely, type SelectQueryBuilder } from "kysely";
import { getDb } from "../db/client";
import { currentCentralDateKey, dateKeyInZone, zonedMidnightToUtc } from "../lib/centralTime";
import { addDays, customerNameFor, locationCodeFor } from "../lib/billing";
import { groupOrdersForShipping } from "../lib/shipmentGrouping";
import { loadOpenNameConflicts } from "../lib/nameConflicts";
import { getBlankShippedCandidates } from "../lib/shipmentAutoLink";
import { scanLabelSlice, fillBlankPartnersChunk, SEARCH_SLICE_COUNT, SEARCH_WINDOW_DAYS } from "../lib/labelSearch";
import { getTracker } from "../lib/easypost";
import { normalizeEasyPostStatus } from "../lib/shipmentStatus";
import { applyTrackerSnapshot } from "../lib/shipmentSync";
import { TERMINAL_SHIPMENT_STATUSES } from "../jobs/easypostReconciliation";
import { upsertJobRun } from "../lib/jobRuns";
import { isOldShipment, oldShipmentCutoffIso, stillWorthRechecking } from "../lib/oldShipments";
import { RECOVERY_MIN_AGE_DAYS, recoverShipmentHistory } from "../lib/historyRecovery";
import { requireAuth, type AppEnv } from "../middleware/auth";
import { recordAudit } from "../lib/audit";
import { buildMultiSheetXls, sanitizeCell } from "../lib/reportEngine";
import { forShippingDisplayStatus } from "../lib/forShippingStatus";
import {
  FOR_SHIPPING_PAGE_SIZE,
  encodeForShippingCursor,
  parseForShippingPaging,
  type ForShippingCursor,
} from "../lib/forShippingPaging";
import {
  LIST_PAGE_SIZE,
  compareRemovedCancelledKeys,
  encodeRemovedCancelledCursor,
  encodeShippedCursor,
  pageAfterKey,
  parseRemovedCancelledPaging,
  parseShippedPaging,
  type RemovedCancelledKey,
  type ShippedCursor,
} from "../lib/listPaging";
import type { Database, Order, OrderCategory, NormalizedShipmentStatus } from "../db/types";

export const shipmentsDashboardRoutes = new Hono<AppEnv>();
shipmentsDashboardRoutes.use("*", requireAuth);

// What the Tracking endpoint (no longer on screen, still served) returns. The three tabs now page instead of being
// cut off at a fixed number of rows — see worker/lib/listPaging.ts.
const LIST_LIMIT = 500;

// Mirrors src/lib/primaryStates.ts (kept as a separate copy, not a shared
// import — the worker and frontend are built by two different bundlers with
// separate tsconfigs, and this app has no existing cross-boundary import in
// that direction; the frontend importing FROM worker/lib is already an
// established pattern (worker/lib/masterlistImport.ts), but the reverse
// isn't, so duplicating this small, stable 7-state business fact is safer
// than risking a build break to share it). Update both if this ever changes.
const PRIMARY_STATES = ["CA", "TX", "FL", "AZ", "WA", "NV", "OR"] as const;

/**
 * Real, newly-exposed bug fixed 2026-08-27: the Shipped tab used to fetch
 * its top LIST_LIMIT (500) rows once and filter Group/State/Status/Search
 * entirely client-side. That was correct while total shipments stayed under
 * 500, but the Masterlist Backfill pushed real shipment rows past 9,600 —
 * so anything outside the 500 most-recently-processed shipments silently
 * never reached the browser at all, making a State/Status/Search filter
 * look broken (e.g. the Dashboard's "By state" chart correctly counting 31
 * non-primary-state orders via an unlimited aggregate query, while the
 * Shipped tab's State=Others filter could only ever find whichever of
 * those 31 happened to still be in the top 500 by processed date — 1, in
 * the real case that surfaced this). Fixed by moving these filters into the
 * SQL query itself (applied before ORDER BY/LIMIT) instead of filtering an
 * already-truncated result client-side, so LIST_LIMIT now only ever cuts
 * off *within* an already-correct, fully-filtered result set.
 */
// Matches the frontend's StatusFilter type exactly (src/pages/
// ShipmentsDashboardPage.tsx) — not the full NormalizedShipmentStatus enum,
// which also has DELIVERY_EXCEPTION/CANCELED. IN_TRANSIT, OUT_FOR_DELIVERY
// and RETURN_TO_SENDER were added 2026-10-16 (explicit request).
const FILTERABLE_STATUSES = [
  "PRE_TRANSIT",
  "IN_TRANSIT",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "RETURN_TO_SENDER",
  "UNKNOWN",
] as const;

export interface DashboardFilters {
  group?: "SMART" | "LEGACY" | "GENERAL";
  state?: string; // a specific 2-letter state, or "OTHERS" for everything outside PRIMARY_STATES
  status?: NormalizedShipmentStatus;
  search?: string;
  // Shipped tab only (2026-10-23): a date range on the Processed Date, inclusive, in
  // CENTRAL-time calendar days — the same days the Billing weeks (Friday–Thursday) use,
  // so "10/16 to 10/22" is exactly one invoice week.
  dateFrom?: string;
  dateTo?: string;
  // Shipped tab only: NOT_INVOICED = Invoice is blank or No; INVOICED = Yes.
  invoice?: "NOT_INVOICED" | "INVOICED";
  // On the For Shipping tab the same from/to range means the Expected Ship Date (2026-10-28; the selector that also
  // offered the Order Date was removed 2026-10-30 at the owner's request).
}

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseDashboardFilters(c: Context): DashboardFilters {
  const q = c.req.query();
  return {
    group: q.group === "SMART" || q.group === "LEGACY" || q.group === "GENERAL" ? q.group : undefined,
    state: q.state || undefined,
    status: (FILTERABLE_STATUSES as readonly string[]).includes(q.status ?? "") ? (q.status as NormalizedShipmentStatus) : undefined,
    search: q.search?.trim() || undefined,
    dateFrom: q.from && DATE_KEY_RE.test(q.from) ? q.from : undefined,
    dateTo: q.to && DATE_KEY_RE.test(q.to) ? q.to : undefined,
    invoice: q.invoice === "NOT_INVOICED" || q.invoice === "INVOICED" ? q.invoice : undefined,
  };
}

// Plain substring search over an Order/Tracking Number (both always
// numeric-ish strings in practice) — matches the exact semantics of the
// client-side `.includes()` check this replaces, so no wildcard-escaping
// machinery is needed for the realistic input domain.
function likeTerm(search: string): string {
  return `%${search}%`;
}

/**
 * Name search is token-based (every whitespace-separated word must appear
 * somewhere in the same name column) rather than one substring match on
 * the whole phrase — the same person is written several different ways
 * across this data: `purchaser_name` is stored "Last, First Middle"
 * (see worker/lib/nameParsing.ts) while `shipping_recipient_name` usually
 * isn't, and the UI additionally renders LEGACY orders with a "Legacy_"
 * prefix that isn't in the stored value at all. Typing what's on screen
 * ("Pelletier John Mark") would miss a stored "Pelletier, John Mark" under
 * a plain LIKE '%…%'; matching per-token makes comma placement and word
 * order irrelevant.
 *
 * The leading "Legacy_" is stripped first so copy-pasting a name straight
 * out of the table still finds its order.
 */
function nameSearchTokens(search: string): string[] {
  return search
    .replace(/^legacy_/i, "")
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

// Both name columns get the "Legacy_" prefix for a Legacy order — "Ship
// To - Name" matches the real bulk shipping report's Delivery Address/Name
// convention (worker/lib/bulkShippingReport.ts); that report's own
// "Bill To" equivalent (Invoice Address/Name) is always a fixed company
// name, not a per-order one, so there's no verified precedent for "Bill To"
// specifically — prefixing it the same way keeps every name field on a
// Legacy order consistently flagged rather than leaving one arbitrarily
// unmarked.
// Exported 2026-09-08 so the manual "Add Order" endpoint's live-detect
// preview (worker/routes/orders.ts, POST /orders/detect-grouping) can name
// a matched candidate order the same way this app displays it everywhere
// else, instead of re-deriving the Legacy_ prefix rule a second time.
export function shipToName(order: Pick<Order, "shipping_recipient_name" | "category">): string {
  return order.category === "LEGACY" ? `Legacy_${order.shipping_recipient_name}` : order.shipping_recipient_name;
}

/**
 * An order in one of these statuses still has something waiting to ship.
 * If it *also* has a `shipments` row, one component has already gone out
 * while another hasn't — the real book/urn split-shipment case (e.g.
 * contract 8504000141722, `special_comments: "1 BOOK"`, where the book
 * shipped and was delivered but the urn is still on hold). This app's
 * schema has exactly one `order_status` per order and cannot represent
 * that split any other way, so such an order legitimately appears in both
 * For Shipping and Shipped; the frontend highlights those rows instead of
 * letting them look like a duplicate or a bug.
 */
const SPLIT_SHIPMENT_STATUSES = ["ON_HOLD", "READY_TO_SHIP", "BATCHED"] as const;

function toUtcMidnight(dateKey: string): number {
  const [y, m, d] = dateKey.split("-").map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d);
}

/** Whole calendar days between two YYYY-MM-DD date keys (b - a), ignoring time-of-day. */
function daysBetweenDateKeys(a: string, b: string): number {
  return Math.round((toUtcMidnight(b) - toUtcMidnight(a)) / 86_400_000);
}

/** "Days Before Shipping" / "For Shipping Today?" — same computation used for both For Shipping and Removed/Cancelled, matching the user's own reference workbook. */
function withShippingCountdown(eligibleShipAt: string, todayDateKey: string) {
  const daysBeforeShipping = daysBetweenDateKeys(todayDateKey, eligibleShipAt.slice(0, 10));
  return { daysBeforeShipping, forShippingToday: daysBeforeShipping <= 0 ? "Yes" : "Not Yet" };
}

// Common address/contact columns mirrored across every tab per the user's
// explicit request to match their internal tracking workbook — "Ship To -
// Name" always carries the "Legacy_" name prefix (Delivery Address/Name
// convention). purchaser_name isn't rendered directly (the "Bill To - Name"
// column that used to be built from it was removed as redundant with
// "Ship To - Name", 2026-08-27) but is still needed for name search
// (nameSearchTokens matches it alongside shipping_recipient_name).
// shipping_recipient_source/beneficiary_last_name used to be selected here
// too, for the old last-name-based Combined/Individual grouping — no longer
// needed since 2026-09-14's address+date-only rule; buildShippedPayload
// selects them itself, scoped to its own dedicated grouping query.
const COMMON_ORDER_COLUMNS = [
  "orders.purchaser_name",
  "orders.shipping_recipient_name",
  "orders.category",
  "orders.primary_street_address",
  "orders.city",
  "orders.state",
  "orders.zip",
  "orders.primary_phone_raw",
  "orders.special_comments",
] as const;

function withCommonNames<T extends { shipping_recipient_name: string; category: OrderCategory | null }>(row: T) {
  return {
    ...row,
    shipToName: shipToName(row),
    shipToCountry: "United States",
  };
}

/**
 * Read-only views mirroring the sheet tabs of the user's own internal
 * tracking workbook (For_Shipping / Shipped / Tracking / RemovedCancelled),
 * shown as one page with a bottom tab strip per their explicit UI request
 * (CLAUDE.md). Not tied to any generated shipping batch — this always
 * reflects live order/shipment state. "Smart Charges" has no backing data
 * yet (no billing/invoice data anywhere in this app — Milestone 7 isn't
 * built) and is intentionally left off the API; the frontend renders it as
 * an explicit placeholder instead of faking a response for it.
 */

// Every non-terminal order lives here now that the standalone Orders page
// is gone (every order should "arrive" somewhere in this dashboard, per
// explicit user instruction) — READY_TO_SHIP/BATCHED (nothing blocking
// them) and ON_HOLD (still waiting out its state hold period) both show up;
// the frontend disables ON_HOLD rows' checkboxes since shipping something
// still legally on hold would violate the hold period this app enforces.
//
// Each of these 4 is extracted into its own exported function (not just a
// route closure) so the read-only Smart Access realm
// (worker/routes/smartAccess.ts) can show the exact same data staff see
// without a second, independently-maintained copy of the query — avoids
// the exact bug class (duplicated queries silently drifting apart) that
// already bit the EasyPost auto-link candidate lookups earlier.
/**
 * How many orders are "today's orders" for Logistics — the number that decides
 * whether the day is light enough to also ship tomorrow's orders early
 * (≤ 10; the frontend owns the threshold). Always unfiltered, like
 * readyToBatchCount: a Group/State/search filter must never make a busy day
 * look light.
 *
 *  - still to ship: due today or overdue — except an overdue ON_HOLD order,
 *    which shows the "Hold" badge and is never a bulk "today" order;
 *  - already shipped today: orders labeled today whose Expected Ship Date is
 *    today or earlier — so shipping a busy day's orders in the morning does not
 *    make the afternoon look light. (An order shipped early does not count.)
 */
async function countOrdersDueToday(db: Kysely<Database>, todayDateKey: string): Promise<number> {
  const startOfToday = zonedMidnightToUtc(todayDateKey).toISOString();
  const startOfTomorrow = zonedMidnightToUtc(addDays(todayDateKey, 1)).toISOString();
  const [stillToShip, shippedToday] = await Promise.all([
    db
      .selectFrom("orders")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("order_status", "in", ["ON_HOLD", "READY_TO_SHIP", "BATCHED"])
      .where("deleted_at", "is", null)
      .where("eligible_ship_at", "<", startOfTomorrow)
      .where((eb) => eb.or([eb("order_status", "!=", "ON_HOLD"), eb("eligible_ship_at", ">=", startOfToday)]))
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("shipments")
      .innerJoin("orders", "orders.id", "shipments.order_id")
      .select((eb) => eb.fn.count<number>("orders.id").distinct().as("n"))
      .where("shipments.label_created_at", ">=", startOfToday)
      .where("orders.deleted_at", "is", null)
      .where("orders.eligible_ship_at", "<", startOfTomorrow)
      .executeTakeFirstOrThrow(),
  ]);
  return Number(stillToShip.n) + Number(shippedToday.n);
}

/**
 * From/To on the For Shipping tab (2026-10-28), inclusive, on the Expected Ship Date. The column is plain text (an ISO
 * instant), so a range on the text (>= "from", < the day after "to") matches exactly the calendar day printed in the
 * column ("Days before shipping" is also counted from that printed day) and still uses the index on `eligible_ship_at`.
 */
function orderDateRange(filters: DashboardFilters) {
  const conditions = [];
  if (filters.dateFrom) conditions.push(sql<boolean>`orders.eligible_ship_at >= ${filters.dateFrom}`);
  if (filters.dateTo) conditions.push(sql<boolean>`orders.eligible_ship_at < ${addDays(filters.dateTo, 1)}`);
  return conditions;
}

const FOR_SHIPPING_STATUSES = ["ON_HOLD", "READY_TO_SHIP", "BATCHED"] as const;

/**
 * Group / State / search on a query over `orders` alone — shared by For Shipping and Removed/Cancelled, so the two
 * tabs can never disagree about what those filters mean (the duplicated-query drift this app has been bitten by before).
 */
function applyGroupStateSearch<O>(query: SelectQueryBuilder<Database, "orders", O>, filters: DashboardFilters): SelectQueryBuilder<Database, "orders", O> {
  let q = query;
  if (filters.group === "GENERAL") q = q.where("category", "is", null);
  else if (filters.group) q = q.where("category", "=", filters.group);
  if (filters.state === "OTHERS") q = q.where("state", "not in", [...PRIMARY_STATES]);
  else if (filters.state) q = q.where("state", "=", filters.state);
  if (filters.search) {
    const term = likeTerm(filters.search);
    const tokens = nameSearchTokens(filters.search);
    q = q.where((eb) =>
      eb.or([
        eb("contract_number", "like", term),
        ...(tokens.length
          ? [
              eb.and(tokens.map((t) => eb("shipping_recipient_name", "like", likeTerm(t)))),
              eb.and(tokens.map((t) => eb("purchaser_name", "like", likeTerm(t)))),
            ]
          : []),
      ]),
    );
  }
  return q;
}

/**
 * Every For Shipping filter in one place, applied to ANY query over `orders` — the page of rows and the
 * "how many match" count — so the two can never disagree about what a filter means.
 */
function applyForShippingFilters<O>(
  query: SelectQueryBuilder<Database, "orders", O>,
  filters: DashboardFilters,
): SelectQueryBuilder<Database, "orders", O> {
  let q = applyGroupStateSearch(query.where("order_status", "in", [...FOR_SHIPPING_STATUSES]).where("deleted_at", "is", null), filters);
  for (const condition of orderDateRange(filters)) q = q.where(condition);
  return q;
}

function hasForShippingFilter(f: DashboardFilters): boolean {
  return Boolean(f.group || f.state || f.search || f.dateFrom || f.dateTo);
}

async function countForShippingMatching(db: Kysely<Database>, filters: DashboardFilters): Promise<number> {
  const row = await applyForShippingFilters(
    db.selectFrom("orders").select((eb) => eb.fn.countAll<number>().as("n")),
    filters,
  ).executeTakeFirstOrThrow();
  return Number(row.n);
}

/**
 * One page of the For Shipping list, ordered by Expected Ship Date and then by id (the tie-break that makes
 * paging deterministic — see worker/lib/forShippingPaging.ts). `opts.cursor` continues after the last row of
 * the previous page. Fetches one row more than asked for to know whether another page exists, without a
 * separate count.
 */
export async function buildForShippingPage(db: Kysely<Database>, filters: DashboardFilters, opts: { limit: number; cursor?: ForShippingCursor | null }) {
  let query = applyForShippingFilters(
    db
      .selectFrom("orders")
      .selectAll()
      // Does this still-to-ship order already have a shipment? If so, one
      // component has gone out while another waits (see
      // SPLIT_SHIPMENT_STATUSES) and the frontend highlights the row.
      //
      // Deliberately a correlated EXISTS rather than a second query with a
      // chunked `WHERE order_id IN (...)`: that first attempt died in
      // production with `D1_ERROR: too many SQL variables at offset 356`
      // on a 200-id chunk (2026-09-01). D1's real bound-parameter ceiling is
      // far below SQLite's textbook 999 — the failure landed around the
      // ~100th parameter — and this app has hit that class of limit before
      // (see the masterlist-import notes in CLAUDE.md). EXISTS binds zero
      // extra parameters and adds no round trip, so it can't regress at any
      // row count.
      .select((eb) =>
        eb
          .exists(eb.selectFrom("shipments").select("shipments.id").whereRef("shipments.order_id", "=", "orders.id"))
          .as("hasShipment"),
      ),
    filters,
  );
  if (opts.cursor) {
    // Keyset paging: everything strictly after the last row already sent, in (date, id) order.
    query = query.where(sql<boolean>`(orders.eligible_ship_at, orders.id) > (${opts.cursor.at}, ${opts.cursor.id})`);
  }
  const rows = await query.orderBy("eligible_ship_at", "asc").orderBy("id", "asc").limit(opts.limit + 1).execute();
  const hasMore = rows.length > opts.limit;
  const pageRows = hasMore ? rows.slice(0, opts.limit) : rows;
  const last = pageRows[pageRows.length - 1];
  const todayDateKey = currentCentralDateKey();
  return {
    todayDateKey,
    orders: pageRows.map((o) => ({
      ...withCommonNames(o),
      ...withShippingCountdown(o.eligible_ship_at, todayDateKey),
      isSplitShipment: Boolean(o.hasShipment),
    })),
    nextCursor: hasMore && last ? encodeForShippingCursor(last) : null,
  };
}

/** The first page plus everything the page header reads (totals and the day's counts). */
export async function buildForShippingPayload(db: Kysely<Database>, filters: DashboardFilters = {}, opts: { limit?: number } = {}) {
  const page = await buildForShippingPage(db, filters, { limit: opts.limit ?? FOR_SHIPPING_PAGE_SIZE });

  // total/readyToBatchCount are always computed from the *unfiltered* full
  // set (a fresh, separate count query) — these drive the page-header "N
  // ready to batch" hint and must never shift just because a display filter
  // is active, or the button's own eligibility count would misleadingly
  // seem to change based on what's currently shown on screen.
  const [{ total }, { readyToBatch }] = await Promise.all([
    db
      .selectFrom("orders")
      .select((eb) => eb.fn.countAll<number>().as("total"))
      .where("order_status", "in", [...FOR_SHIPPING_STATUSES])
      .where("deleted_at", "is", null)
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("orders")
      .select((eb) => eb.fn.countAll<number>().as("readyToBatch"))
      .where("order_status", "=", "READY_TO_SHIP")
      .where("category", "is not", null)
      .where("deleted_at", "is", null)
      // Mirrors the same eligible_ship_at <= now guard shippingBatches.ts's
      // real batch-generation query now applies (2026-08-27 fix) — this
      // hint would otherwise promise a count "Generate & download
      // reports" wouldn't actually match, the moment a HISTORICAL_BACKFILL
      // order's status is READY_TO_SHIP but its real Expected Ship Date
      // hasn't arrived yet.
      .where("eligible_ship_at", "<=", new Date().toISOString())
      .executeTakeFirstOrThrow(),
  ]);

  // How many orders the current filters match — what "Showing N of M" counts against. Without a filter it is
  // simply the total, so no second count is run.
  const matchingCount = hasForShippingFilter(filters) ? await countForShippingMatching(db, filters) : Number(total);
  const dueTodayCount = await countOrdersDueToday(db, page.todayDateKey);

  return {
    todayDateKey: page.todayDateKey,
    total: Number(total),
    matchingCount,
    readyToBatchCount: Number(readyToBatch),
    dueTodayCount,
    orders: page.orders,
    nextCursor: page.nextCursor,
  };
}

/** What GET /for-shipping answers: the first page carries the header counts, a later page (with a cursor) just the rows. */
export async function buildForShippingForRequest(
  db: Kysely<Database>,
  filters: DashboardFilters,
  paging: { limit: number; cursor: ForShippingCursor | null },
) {
  if (paging.cursor) return buildForShippingPage(db, filters, { limit: paging.limit, cursor: paging.cursor });
  return buildForShippingPayload(db, filters, { limit: paging.limit });
}

// Name conflicts (2026-10-14: a later CET upload carried an already-registered
// Order Number under a different name) are attached ONLY by these staff
// routes, never inside the shared build*Payload functions above: Smart
// Access calls those same functions, and it is a read-only realm that can't
// resolve a conflict anyway — so it has no business seeing the uploaded
// row's alternative name/address. One zero-parameter query (open conflicts
// are few) rather than a per-row lookup.
shipmentsDashboardRoutes.get("/for-shipping", async (c) => {
  const db = getDb(c.env.DB);
  const paging = parseForShippingPaging(c.req.query());
  if ("error" in paging) return c.json({ error: "INVALID_INPUT", message: paging.error }, 400);
  const [result, conflicts] = await Promise.all([
    buildForShippingForRequest(db, parseDashboardFilters(c), paging),
    loadOpenNameConflicts(db),
  ]);
  return c.json({ ...result, orders: result.orders.map((o) => ({ ...o, nameConflicts: conflicts.get(o.id) ?? [] })) });
});

/**
 * Every Shipped filter in one place, applied to the page of rows AND to the "how many match" count, so the two can
 * never disagree about what a filter means (the duplicated-query drift this app has been bitten by before).
 *
 * Returned shipments normally live in Removed/Cancelled, not here. They show up on this tab ONLY when staff explicitly
 * pick Status = "Returned to Sender" — an explicit request (2026-10-16) to be able to list them with the other
 * statuses; the default view is unchanged.
 */
function applyShippedFilters<O>(
  query: SelectQueryBuilder<Database, "shipments" | "orders", O>,
  filters: DashboardFilters,
): SelectQueryBuilder<Database, "shipments" | "orders", O> {
  let q = query.where("orders.deleted_at", "is", null);

  // Return-to-sender shipments move to Removed/Cancelled instead — "deben
  // de salir... de shipped" (they exit Shipped once returned) — unless the
  // Status filter asks for them explicitly.
  if (filters.status !== "RETURN_TO_SENDER") q = q.where("shipments.normalized_status", "!=", "RETURN_TO_SENDER");

  if (filters.group === "GENERAL") q = q.where("orders.category", "is", null);
  else if (filters.group) q = q.where("orders.category", "=", filters.group);
  if (filters.state === "OTHERS") q = q.where("orders.state", "not in", [...PRIMARY_STATES]);
  else if (filters.state) q = q.where("orders.state", "=", filters.state);
  if (filters.status) q = q.where("shipments.normalized_status", "=", filters.status);
  // Date range (2026-10-23): Central-time days, inclusive — [start of `from`, start of the
  // day after `to`). label_created_at is an ISO UTC instant, so plain text comparison works.
  if (filters.dateFrom) q = q.where("shipments.label_created_at", ">=", zonedMidnightToUtc(filters.dateFrom).toISOString());
  if (filters.dateTo) q = q.where("shipments.label_created_at", "<", zonedMidnightToUtc(addDays(filters.dateTo, 1)).toISOString());
  if (filters.invoice === "INVOICED") q = q.where("orders.invoice_sent", "=", "YES");
  else if (filters.invoice === "NOT_INVOICED") q = q.where((eb) => eb.or([eb("orders.invoice_sent", "is", null), eb("orders.invoice_sent", "!=", "YES")]));
  if (filters.search) {
    const term = likeTerm(filters.search);
    const tokens = nameSearchTokens(filters.search);
    q = q.where((eb) =>
      eb.or([
        eb("orders.contract_number", "like", term),
        eb("shipments.tracking_number", "like", term),
        ...(tokens.length
          ? [
              eb.and(tokens.map((t) => eb("orders.shipping_recipient_name", "like", likeTerm(t)))),
              eb.and(tokens.map((t) => eb("orders.purchaser_name", "like", likeTerm(t)))),
            ]
          : []),
      ]),
    );
  }
  return q;
}

async function countShippedMatching(db: Kysely<Database>, filters: DashboardFilters): Promise<number> {
  const row = await applyShippedFilters(
    db
      .selectFrom("shipments")
      .innerJoin("orders", "orders.id", "shipments.order_id")
      .select((eb) => eb.fn.countAll<number>().as("n")),
    filters,
  ).executeTakeFirstOrThrow();
  return Number(row.n);
}

/**
 * One page of the Shipped list: newest Processed Date first, then newest shipment id (the tie-break — a bulk "mark as
 * shipped" stamps a whole batch with the same timestamp). `opts.cursor` continues after the last row of the previous
 * page (see worker/lib/listPaging.ts). Fetches one row more than asked for to know whether another page exists,
 * without a separate count.
 */
export async function buildShippedPage(db: Kysely<Database>, filters: DashboardFilters, opts: { limit: number; cursor?: ShippedCursor | null }) {
  const includeReturned = filters.status === "RETURN_TO_SENDER";
  let query = applyShippedFilters(
    db
      .selectFrom("shipments")
      .innerJoin("orders", "orders.id", "shipments.order_id")
      .select([
        "orders.id as orderId",
        "shipments.id as shipmentId",
        "orders.contract_number",
        "orders.sale_date",
        "orders.sale_entry_date",
        "shipments.label_created_at",
        "shipments.carrier",
        "shipments.tracking_number",
        "shipments.normalized_status",
        "shipments.sync_flag",
        // Only whether a tracker exists (never the tracker id itself): the "Old
        // shipment" display needs it — see isOldShipment (oldShipments.ts).
        sql<number>`(shipments.provider_tracker_id IS NOT NULL)`.as("hasTracker"),
        // Per-package note (migration 0021) — e.g. "2 BOOKS" on a re-send of
        // an order that already shipped once.
        "shipments.remarks as shipmentRemarks",
        "orders.invoice_sent",
        // Drives the split-shipment highlight (see SPLIT_SHIPMENT_STATUSES):
        // a shipped row whose order is still in a pre-shipment status means
        // one component has shipped while another is still pending.
        "orders.order_status",
        // Manual per-order correction from the "Add Order" page
        // (worker/routes/orders.ts) — checked first, below, before falling
        // back to the usual tracking-number/prediction logic.
        "orders.combined_override",
        // Set when the delivery address was edited inside the app — highlights the row (migration 0025).
        "orders.address_edited_at",
        // Set when the recipient name was edited inside the app — same highlight plus a "Check label name" tag (migration 0026).
        "orders.recipient_name_edited_at",
        // Real Odoo invoice number, once matched (Invoices page, "Matched
        // Order" column) — a scalar subquery rather than a LEFT JOIN so an
        // order that somehow ended up with more than one invoice row
        // pointing at it (e.g. a corrected re-issue) can never duplicate
        // this table's own rows; `orderBy` inside picks the most recent one
        // deterministically instead of leaving it to whichever row the
        // planner happens to return first.
        //
        // 2026-10-20: an invoice issued from the dashboard's own Billing section
        // (worker/routes/billing.ts) takes precedence over an Odoo one — it is the
        // current original; the Odoo match stays as the fallback for everything
        // invoiced before the dashboard took over.
        //
        // 2026-10-21: Odoo's weekly per-location invoices bill dozens of orders, so
        // the Odoo side reads odoo_invoice_orders (one row per invoice + order, filled
        // by the Invoices sync) — every invoice that bills the order, newest first
        // (an order billed twice, e.g. a re-send, shows both numbers). The old
        // one-order-per-invoice match stays as the last fallback.
        sql<string | null>`COALESCE(
          (SELECT bi.invoice_number FROM billing_invoice_shipments bs
             JOIN billing_invoices bi ON bi.id = bs.invoice_id
            WHERE bs.order_id = orders.id AND bi.status = 'ISSUED' LIMIT 1),
          (SELECT group_concat(n, ', ') FROM (
             SELECT l.invoice_number AS n FROM odoo_invoice_orders l
              WHERE l.order_id = orders.id ORDER BY l.invoice_date DESC, l.invoice_number DESC)),
          (SELECT invoices.invoice_number FROM invoices
            WHERE invoices.order_id = orders.id ORDER BY invoices.invoice_date DESC LIMIT 1)
        )`.as("invoiceNumber"),
        ...COMMON_ORDER_COLUMNS,
      ]),
    filters,
  );

  if (opts.cursor) {
    // Keyset paging, newest first: everything strictly after the last row already sent. A shipment without a
    // Processed Date sorts after every dated one (SQLite puts NULL last in DESC order), so once the dated rows are
    // used up the undated ones follow, ordered by id among themselves.
    query = query.where(
      opts.cursor.at !== null
        ? sql<boolean>`((shipments.label_created_at, shipments.id) < (${opts.cursor.at}, ${opts.cursor.id}) OR shipments.label_created_at IS NULL)`
        : sql<boolean>`(shipments.label_created_at IS NULL AND shipments.id < ${opts.cursor.id})`,
    );
  }
  const rows = await query
    .orderBy("shipments.label_created_at", "desc")
    .orderBy("shipments.id", "desc")
    .limit(opts.limit + 1)
    .execute();
  const hasMore = rows.length > opts.limit;
  const pageRows = hasMore ? rows.slice(0, opts.limit) : rows;
  const last = pageRows[pageRows.length - 1];
  const now = new Date();

  // 2026-09-14: Combined/Individual is now decided the same way everywhere
  // in the app — same Order Date + same delivery address
  // (groupOrdersForShipping/groupingKey, worker/lib/shipmentGrouping.ts) —
  // per explicit user correction, superseding two earlier ideas: requiring
  // the same last name too (dropped — a shared last name doesn't mean a
  // shared package, and a different last name doesn't rule one out), and
  // trusting a shared tracking_number as "ground truth" once one exists
  // (dropped — a tracking number is added long after the order itself is
  // imported, and the 2026-09-14 audit found it can even be accidentally
  // duplicated across unrelated orders; unreliable for something actually
  // decided at packing time from data the order has had since day one).
  //
  // Computed over every currently-shipped order (not just this page's
  // LIST_LIMIT/filtered window) so two genuinely combined orders can never
  // land on opposite sides of a pagination or filter cutoff and go
  // uncompared — the same pagination-blind-spot class already fixed once
  // for Group/State/Status/Search elsewhere in this file, and again for
  // the tracking-number check this replaces.
  let groupingQuery = db
    .selectFrom("shipments")
    .innerJoin("orders", "orders.id", "shipments.order_id")
    .select([
      "orders.id as orderId",
      "orders.category",
      "orders.primary_street_address",
      "orders.city",
      "orders.state",
      "orders.zip",
      "orders.sale_date",
      "orders.sale_entry_date",
      "orders.shipping_recipient_source",
      "orders.beneficiary_last_name",
      "orders.purchaser_name",
      "orders.shipping_recipient_name",
    ])
    .where("orders.deleted_at", "is", null);
  if (!includeReturned) groupingQuery = groupingQuery.where("shipments.normalized_status", "!=", "RETURN_TO_SENDER");
  const allShippedForGrouping = await groupingQuery.execute();

  // An order can have more than one shipment (a re-send under the same Order
  // Number), but it is ONE order for grouping — feeding it twice would pair it
  // with itself ("Combined") and shift every pair at that address.
  const groupableByOrderId = new Map(allShippedForGrouping.map((r) => [r.orderId, r]));

  // Keyed by the real order id, not array position — found 2026-09-11:
  // groupOrdersForShipping's output isn't guaranteed to stay in the same
  // order as the input array it's given whenever 3+ orders of different
  // households are interleaved (it clusters by address, not by input
  // position), so a positional `grouped[gi] <-> indexed[gi]` correspondence
  // would silently mismatch rows to the wrong Combined/Individual result.
  const combinedByOrderId = new Map<string, boolean>();
  for (const category of ["SMART", "LEGACY"] as const) {
    const grouped = groupOrdersForShipping([...groupableByOrderId.values()].filter((r) => r.category === category));
    for (const g of grouped) combinedByOrderId.set(g.order.orderId, g.isCombined);
  }

  return {
    shipments: pageRows.map((r) => ({
      ...withCommonNames(r),
      combinedIndividual:
        r.combined_override === "COMBINED"
          ? "Combined"
          : r.combined_override === "INDIVIDUAL"
            ? "Individual"
            : combinedByOrderId.get(r.orderId)
              ? "Combined"
              : "Individual",
      isSplitShipment: (SPLIT_SHIPMENT_STATUSES as readonly string[]).includes(r.order_status),
      // UNKNOWN for 150+ days at EasyPost: shown as "Old shipment" and never re-checked.
      isOldShipment: isOldShipment(r, now),
    })),
    nextCursor: hasMore && last ? encodeShippedCursor(last) : null,
  };
}

/**
 * The first page of the Shipped list plus how many shipments the current filters match — what "Showing N of M"
 * counts against. The count runs alongside the page; later pages (asked for with a cursor) skip it.
 */
export async function buildShippedPayload(db: Kysely<Database>, filters: DashboardFilters = {}, opts: { limit?: number } = {}) {
  const [page, matchingCount] = await Promise.all([
    buildShippedPage(db, filters, { limit: opts.limit ?? LIST_PAGE_SIZE }),
    countShippedMatching(db, filters),
  ]);
  return { matchingCount, shipments: page.shipments, nextCursor: page.nextCursor };
}

/** What GET /shipped answers: the first page carries the count, a later page (with a cursor) just the rows. */
export async function buildShippedForRequest(db: Kysely<Database>, filters: DashboardFilters, paging: { limit: number; cursor: ShippedCursor | null }) {
  if (paging.cursor) return buildShippedPage(db, filters, { limit: paging.limit, cursor: paging.cursor });
  return buildShippedPayload(db, filters, { limit: paging.limit });
}

// Export of the Shipped list to Excel (.xls) — 2026-10-23, for the person who reconciles the
// weekly invoices against Odoo (she asked for "10/16 to 10/22, only not invoiced"). Same filters as
// the tab itself (parseDashboardFilters) but without its row cap, so the file always has every
// matching shipment. Written as .xls (BIFF8) like the other reports (Odoo can't read the newer
// format). A second sheet counts orders per location — Odoo's "Orders to Invoice" screen is
// grouped by customer, so that is the view to compare against. Allowed for the Billing profile
// (read-only), recorded in the audit log.
const EXPORT_LIMIT = 20000;

function mmddyyyy(dateKey: string | null | undefined): string {
  if (!dateKey) return "";
  const [y, m, d] = dateKey.slice(0, 10).split("-");
  return `${m}/${d}/${y}`;
}

function exportFileName(f: DashboardFilters): string {
  const parts = ["Shipped"];
  if (f.dateFrom || f.dateTo) parts.push(`${f.dateFrom ?? "start"}_to_${f.dateTo ?? "today"}`);
  if (f.invoice === "NOT_INVOICED") parts.push("not-invoiced");
  else if (f.invoice === "INVOICED") parts.push("invoiced");
  if (f.group) parts.push(f.group.toLowerCase());
  if (f.state) parts.push(f.state.toLowerCase());
  return `${parts.join("_")}.xls`;
}

shipmentsDashboardRoutes.get("/shipped/export", async (c) => {
  const db = getDb(c.env.DB);
  const filters = parseDashboardFilters(c);
  const { shipments: rows, nextCursor } = await buildShippedPage(db, filters, { limit: EXPORT_LIMIT });
  if (nextCursor !== null) {
    return c.json({ error: "TOO_MANY_ROWS", message: `More than ${EXPORT_LIMIT} shipments match — narrow the dates and export again.` }, 422);
  }

  const invoiceLabel = (v: string | null) => (v === "YES" ? "Yes" : v === "NO" ? "No" : "");
  const header = [
    "Location",
    "Customer",
    "Order Number",
    "Ship To - Name",
    "State",
    "Group",
    "Order Date",
    "Processed Date (Shipping)",
    "Combined/Individual",
    "Carrier",
    "Tracking Number",
    "Shipment Status",
    "Invoice",
    "Invoice Number",
    "Remarks",
  ];
  const body = rows.map((r) => {
    const location = locationCodeFor(r.contract_number);
    return [
      location,
      customerNameFor(location),
      r.contract_number,
      r.shipToName,
      r.state,
      r.category === "SMART" ? "Smart" : r.category === "LEGACY" ? "Legacy" : "General",
      mmddyyyy(r.sale_date),
      // Central calendar day — the day the Billing weeks use (the on-screen column shows the UTC day).
      r.label_created_at ? mmddyyyy(dateKeyInZone(new Date(r.label_created_at))) : "",
      r.combinedIndividual,
      r.carrier ?? "",
      r.tracking_number ?? "",
      r.normalized_status.replaceAll("_", " "),
      invoiceLabel(r.invoice_sent),
      r.invoiceNumber ?? "",
      [r.special_comments, r.shipmentRemarks ? `This package: ${r.shipmentRemarks}` : null].filter(Boolean).join(" · "),
    ].map(sanitizeCell);
  });

  // Orders per location (an order shipped twice counts once per shipment row, like the list does).
  const perLocation = new Map<string, { orders: number; combined: number; invoiced: number }>();
  for (const r of rows) {
    const location = locationCodeFor(r.contract_number);
    const entry = perLocation.get(location) ?? { orders: 0, combined: 0, invoiced: 0 };
    entry.orders += 1;
    if (r.combinedIndividual === "Combined") entry.combined += 1;
    if (r.invoice_sent === "YES") entry.invoiced += 1;
    perLocation.set(location, entry);
  }
  const stats = [...perLocation.entries()].sort(([a], [b]) => a.localeCompare(b));
  const locationRows = stats.map(([location, e]) => [location, customerNameFor(location), e.orders, e.combined, e.orders - e.combined, e.invoiced, e.orders - e.invoiced]);
  const sumOf = (pick: (e: { orders: number; combined: number; invoiced: number }) => number) => stats.reduce((t, [, e]) => t + pick(e), 0);
  const totals = [
    sumOf((e) => e.orders),
    sumOf((e) => e.combined),
    sumOf((e) => e.orders - e.combined),
    sumOf((e) => e.invoiced),
    sumOf((e) => e.orders - e.invoiced),
  ];

  const buffer = buildMultiSheetXls([
    { name: "Shipped", rows: [header, ...body] },
    {
      name: "By location",
      rows: [
        ["Location", "Customer", "Orders", "Combined", "Individual", "Invoiced", "Not invoiced"],
        ...locationRows,
        ["", "Total", ...totals],
      ],
    },
  ]);

  const user = c.get("user");
  await recordAudit(db, {
    userId: user.id,
    action: "SHIPPED_LIST_EXPORTED",
    entityType: "SHIPMENT",
    entityId: "shipped-list",
    reason: `Exported ${rows.length} shipped order(s) to Excel.`,
    newValues: { filters, rowCount: rows.length },
    correlationId: c.get("correlationId"),
  });

  return new Response(buffer, {
    headers: {
      "Content-Type": "application/vnd.ms-excel",
      "Content-Disposition": `attachment; filename="${exportFileName(filters)}"`,
    },
  });
});

// Excel export of the For Shipping list (2026-10-28) — same filters as the tab (including the
// From/To range on the Expected Ship Date), no row cap, same columns and the same
// "Order Status" label the screen shows. Read-only, recorded in the audit log.
function forShippingExportFileName(f: DashboardFilters): string {
  const parts = ["For_Shipping"];
  if (f.dateFrom || f.dateTo) {
    parts.push("expected-ship");
    parts.push(`${f.dateFrom ?? "start"}_to_${f.dateTo ?? "end"}`);
  }
  if (f.group) parts.push(f.group.toLowerCase());
  if (f.state) parts.push(f.state.toLowerCase());
  return `${parts.join("_")}.xls`;
}

shipmentsDashboardRoutes.get("/for-shipping/export", async (c) => {
  const db = getDb(c.env.DB);
  const filters = parseDashboardFilters(c);
  const { orders } = await buildForShippingPage(db, filters, { limit: EXPORT_LIMIT });
  if (orders.length >= EXPORT_LIMIT) {
    return c.json({ error: "TOO_MANY_ROWS", message: `More than ${EXPORT_LIMIT} orders match — narrow the dates and export again.` }, 422);
  }

  const header = [
    "Order Number",
    "Ship To - Name",
    "Group",
    "Order Date",
    "Expected Ship Date",
    "Days before shipping",
    "Order Status",
    "Ship To Address 1",
    "Ship To City",
    "Ship To State",
    "Ship To Country",
    "ZIP Code",
    "Phone Number",
    "Remarks",
  ];
  const body = orders.map((o) =>
    [
      o.contract_number,
      o.shipToName,
      o.category === "SMART" ? "Smart" : o.category === "LEGACY" ? "Legacy" : "General",
      mmddyyyy(o.sale_date),
      mmddyyyy(o.eligible_ship_at),
      o.daysBeforeShipping,
      forShippingDisplayStatus(o),
      o.primary_street_address ?? "",
      o.city ?? "",
      o.state,
      o.shipToCountry,
      o.zip ?? "",
      o.primary_phone_raw ?? "",
      o.special_comments ?? "",
    ].map(sanitizeCell),
  );

  const buffer = buildMultiSheetXls([{ name: "For Shipping", rows: [header, ...body] }]);

  const user = c.get("user");
  await recordAudit(db, {
    userId: user.id,
    action: "FOR_SHIPPING_LIST_EXPORTED",
    entityType: "ORDER",
    entityId: "for-shipping-list",
    reason: `Exported ${orders.length} order(s) from For Shipping to Excel.`,
    newValues: { filters, rowCount: orders.length },
    correlationId: c.get("correlationId"),
  });

  return new Response(buffer, {
    headers: {
      "Content-Type": "application/vnd.ms-excel",
      "Content-Disposition": `attachment; filename="${forShippingExportFileName(filters)}"`,
    },
  });
});

shipmentsDashboardRoutes.get("/shipped", async (c) => {
  const db = getDb(c.env.DB);
  const paging = parseShippedPaging(c.req.query());
  if ("error" in paging) return c.json({ error: "INVALID_INPUT", message: paging.error }, 400);
  const [result, conflicts] = await Promise.all([buildShippedForRequest(db, parseDashboardFilters(c), paging), loadOpenNameConflicts(db)]);
  return c.json({ ...result, shipments: result.shipments.map((r) => ({ ...r, nameConflicts: conflicts.get(r.orderId) ?? [] })) });
});

// Deliberately just 3 columns per explicit user instruction ("Tracking debe
// ser más simplificado, solo deben aparecer 3 columnas: Order Number,
// Tracking Reference y Status") — Tracking Reference is the same underlying
// value as Shipped's "Tracking Number" (auto-fills the moment that field is
// set, since both read from `shipments.tracking_number` directly; no
// separate column or sync needed). Also excludes RETURN_TO_SENDER, same as
// /shipped, so a returned shipment consistently disappears from both at once.
export async function buildTrackingPayload(db: Kysely<Database>) {
  return db
    .selectFrom("shipments")
    .innerJoin("orders", "orders.id", "shipments.order_id")
    .select([
      "shipments.id as shipmentId",
      "orders.contract_number as orderNumber",
      "orders.category",
      "shipments.tracking_number as trackingReference",
      "shipments.normalized_status as status",
      "shipments.sync_flag",
    ])
    .where("shipments.normalized_status", "!=", "RETURN_TO_SENDER")
    .where("orders.deleted_at", "is", null)
    .orderBy("shipments.last_synced_at", "desc")
    .limit(LIST_LIMIT)
    .execute();
}

shipmentsDashboardRoutes.get("/tracking", async (c) => c.json(await buildTrackingPayload(getDb(c.env.DB))));

// Union of three sources: explicitly CANCELED orders, shipments that came
// back RETURN_TO_SENDER — "en removed and cancel deben de salir todas las
// ordenes de shipped" (once a shipment is returned, it exits Shipped/
// Tracking and surfaces here instead) — and, per explicit user instruction,
// orders soft-"Cancelled" via the Cancel button on For Shipping/Shipped
// (deleted_at set, soft_delete_kind='CANCELLED'): rather than inventing a
// second, separately-implemented "cancelled" concept living on its own
// page, those surface right here alongside the real ones, distinguished
// only by `canRestore` (true for the soft-cancelled source — the only one
// of the three with a real, reversible undo; a plain CANCELED status or a
// RETURN_TO_SENDER shipment has no clean "restore" semantic and never has).
//
// The three sources are queried separately (each uses its own index) and merged here. The list is shown one source
// after the other, newest event first inside each (worker/lib/listPaging.ts: RemovedCancelledKey), and pages by a
// cursor over that order, like the other two tabs (2026-10-30). The whole merged set is small (a few hundred rows
// at most), so it is built in memory and sliced; the per-source ceiling below is only a safety net, far above any
// real size — it used to be 500, which would have silently hidden rows the day a source passed it.
const REMOVED_CANCELLED_SOURCE_CAP = 5000;

export async function buildRemovedCancelledPage(db: Kysely<Database>, filters: DashboardFilters, opts: { limit: number; cursor?: RemovedCancelledKey | null }) {
  const todayDateKey = currentCentralDateKey();

  // Source 0: the order itself was marked CANCELED.
  const canceledQuery = applyGroupStateSearch(
    db.selectFrom("orders").selectAll().where("order_status", "=", "CANCELED").where("deleted_at", "is", null),
    filters,
  );
  // Source 1: one of its shipments came back RETURN_TO_SENDER. `IN (subquery)` rather than EXISTS: SQLite then starts
  // from the few returned shipments (index on normalized_status) instead of probing every order.
  const returnedQuery = applyGroupStateSearch(
    db
      .selectFrom("orders")
      .selectAll()
      .select(
        sql<string | null>`(SELECT MAX(s.last_synced_at) FROM shipments s WHERE s.order_id = orders.id AND s.normalized_status = 'RETURN_TO_SENDER')`.as(
          "returned_sync_at",
        ),
      )
      .where("deleted_at", "is", null)
      .where("id", "in", (eb) => eb.selectFrom("shipments").select("shipments.order_id").where("shipments.normalized_status", "=", "RETURN_TO_SENDER")),
    filters,
  );
  // Source 2: cancelled with the Cancel button (reversible — the only source that can be restored).
  const softCancelledQuery = applyGroupStateSearch(
    db.selectFrom("orders").selectAll().where("deleted_at", "is not", null).where("soft_delete_kind", "=", "CANCELLED"),
    filters,
  );

  const [canceledOrders, returnedRows, softCancelledOrders] = await Promise.all([
    canceledQuery.orderBy("updated_at", "desc").limit(REMOVED_CANCELLED_SOURCE_CAP).execute(),
    returnedQuery.limit(REMOVED_CANCELLED_SOURCE_CAP).execute(),
    softCancelledQuery.orderBy("deleted_at", "desc").limit(REMOVED_CANCELLED_SOURCE_CAP).execute(),
  ]);

  // An order in two sources (CANCELED with a returned shipment) is listed once, at the first one.
  const items = new Map<string, { order: Order; key: RemovedCancelledKey; canRestore: boolean }>();
  for (const o of canceledOrders) items.set(o.id, { order: o, key: { rank: 0, at: o.updated_at, id: o.id }, canRestore: false });
  for (const { returned_sync_at, ...o } of returnedRows) {
    if (!items.has(o.id)) items.set(o.id, { order: o, key: { rank: 1, at: returned_sync_at ?? o.updated_at, id: o.id }, canRestore: false });
  }
  for (const o of softCancelledOrders) items.set(o.id, { order: o, key: { rank: 2, at: o.deleted_at ?? o.updated_at, id: o.id }, canRestore: true });

  const sorted = [...items.values()].sort((a, b) => compareRemovedCancelledKeys(a.key, b.key));
  const { page, hasMore } = pageAfterKey(sorted, (item) => item.key, opts.cursor ?? null, opts.limit);
  const last = page[page.length - 1];

  return {
    // How many rows the filters match in total — what "Showing N of M" counts against.
    matchingCount: sorted.length,
    orders: page.map((item) => ({
      ...withCommonNames(item.order),
      ...withShippingCountdown(item.order.eligible_ship_at, todayDateKey),
      canRestore: item.canRestore,
    })),
    nextCursor: hasMore && last ? encodeRemovedCancelledCursor(last.key) : null,
  };
}

shipmentsDashboardRoutes.get("/removed-cancelled", async (c) => {
  const db = getDb(c.env.DB);
  const paging = parseRemovedCancelledPaging(c.req.query());
  if ("error" in paging) return c.json({ error: "INVALID_INPUT", message: paging.error }, 400);
  const [result, conflicts] = await Promise.all([buildRemovedCancelledPage(db, parseDashboardFilters(c), paging), loadOpenNameConflicts(db)]);
  return c.json({ ...result, orders: result.orders.map((o) => ({ ...o, nameConflicts: conflicts.get(o.id) ?? [] })) });
});

/**
 * Real gap reported 2026-09-07: search is scoped to whichever tab is on
 * screen (each tab is its own query, its own LIST_LIMIT) — a term that
 * matches a real order sitting in a *different* tab (e.g. an already-
 * Shipped order searched from For Shipping) correctly returns zero results
 * there, which reads as "the order doesn't exist" even though it does.
 * Called only when the active tab's own search already came back empty,
 * so this never doubles the normal per-keystroke query load. Reuses the
 * exact same build*Page functions every tab's own endpoint already
 * calls — never a second, independently-drifting copy of the match
 * predicate (the exact bug class this app has hit more than once before).
 * One row per tab is enough to know whether the term matches anything there.
 */
export async function buildLocatePayload(db: Kysely<Database>, q: string) {
  const [forShipping, shipped, removedCancelled] = await Promise.all([
    buildForShippingPage(db, { search: q }, { limit: 1 }),
    buildShippedPage(db, { search: q }, { limit: 1 }),
    buildRemovedCancelledPage(db, { search: q }, { limit: 1 }),
  ]);
  return {
    forShipping: forShipping.orders.length > 0,
    shipped: shipped.shipments.length > 0,
    removedCancelled: removedCancelled.orders.length > 0,
  };
}

shipmentsDashboardRoutes.get("/locate", async (c) => {
  const q = (c.req.query("q") ?? "").trim();
  if (!q) return c.json({ forShipping: false, shipped: false, removedCancelled: false });
  return c.json(await buildLocatePayload(getDb(c.env.DB), q));
});

/**
 * "Refresh tracking" (Shipped tab) — a manual, on-demand pull, done as a
 * sequence of SHORT requests driven by the page (it shows live progress and
 * any error), not one long request. The first version did everything in one
 * call; the owner's first real click linked 541 orders and then died at
 * Cloudflare's ~10,000-subrequest limit, leaving the button on "Refreshing…"
 * with no result (2026-10-16). Every step is bounded and idempotent:
 *
 *   { step: "resync", afterId? }          re-checks up to RESYNC_CHUNK in-flight
 *                                         trackers; returns nextAfterId until done
 *   { step: "partners", afterId? }        gives blank Combined-pair partners their
 *                                         tracked partner's tracker (see labelSearch.ts)
 *   { step: "search", slice, beforeId? }  scans one 4-day slice of EasyPost labels
 *                                         (worker/lib/labelSearch.ts); returns
 *                                         nextBeforeId until the slice is done
 *   { step: "finish", totals }            writes the "Last synced" record
 *
 * The webhook (worker/routes/webhooksEasypost.ts) and the scheduled label search
 * (worker/jobs/easypostLabelSearch.ts) do the same work without anyone clicking.
 *
 * Two buttons drive these steps (split 2026-10-21 at the owner's request):
 *   "Update statuses"       -> resync, recover, finish(kind: "statuses")
 *                              (resync skips UNKNOWN shipments older than 150 days;
 *                              recover looks up the ORIGINAL EasyPost tracker of
 *                              old UNKNOWN ones — see historyRecovery.ts)
 *   "Find tracking numbers" -> partners, search×slices, finish (the original job record)
 */
const RESYNC_CHUNK = 40;
const RESYNC_CONCURRENCY = 5;

// job_runs names behind the two Shipped-tab buttons. The first keeps the name the
// old single "Refresh tracking" button used (its "Last synced" record).
const NUMBER_SEARCH_JOB = "manual_easypost_sync";
const STATUS_UPDATE_JOB = "manual_easypost_status_update";

async function resyncTrackedChunk(
  db: ReturnType<typeof getDb>,
  apiKey: string,
  afterId: string | undefined,
): Promise<{ checked: number; updated: number; failed: number; nextAfterId: string | null; total: number | null }> {
  // Delivered / returned / canceled shipments are final, and an UNKNOWN one older
  // than 150 days can't change either (the carrier returns no history that old —
  // see oldShipments.ts) — none of those is re-fetched.
  const cutoff = oldShipmentCutoffIso();
  let query = db
    .selectFrom("shipments")
    .selectAll()
    .where("provider_tracker_id", "is not", null)
    .where("normalized_status", "not in", TERMINAL_SHIPMENT_STATUSES as never[])
    .where(stillWorthRechecking(cutoff))
    .orderBy("id", "asc")
    .limit(RESYNC_CHUNK);
  if (afterId) query = query.where("id", ">", afterId);
  const chunk = await query.execute();

  // How many there are in all, sent with the first chunk only so the page can
  // show "N of M" (one extra count per click, not per chunk).
  let total: number | null = null;
  if (!afterId) {
    const row = await db
      .selectFrom("shipments")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("provider_tracker_id", "is not", null)
      .where("normalized_status", "not in", TERMINAL_SHIPMENT_STATUSES as never[])
      .where(stillWorthRechecking(cutoff))
      .executeTakeFirst();
    total = Number(row?.n ?? 0);
  }

  let updated = 0;
  let failed = 0;
  for (let i = 0; i < chunk.length; i += RESYNC_CONCURRENCY) {
    await Promise.all(
      chunk.slice(i, i + RESYNC_CONCURRENCY).map(async (shipment) => {
        try {
          const tracker = await getTracker(apiKey, shipment.provider_tracker_id!);
          const beforeStatus = shipment.normalized_status;
          const { updated: statusApplied } = await applyTrackerSnapshot(db, shipment, tracker);
          if (statusApplied && normalizeEasyPostStatus(tracker.status) !== beforeStatus) {
            await db.updateTable("shipments").set({ sync_flag: "UPDATED" }).where("id", "=", shipment.id).execute();
            updated++;
          }
        } catch {
          failed++; // counted and reported — one bad tracker must not abort the rest, but must not be invisible either
        }
      }),
    );
  }
  return { checked: chunk.length, updated, failed, nextAfterId: chunk.length === RESYNC_CHUNK ? chunk[chunk.length - 1]!.id : null, total };
}

// "Recovering history" (2026-10-21): shipments whose tracker is still `unknown`
// although the label is old. The tracker this app registered for a typed-in number
// is empty, but for a label bought through EasyPost the ORIGINAL tracker still
// holds the whole history — recoverShipmentHistory finds it by tracking code.
// EasyPost rate-limits these list calls (5 at once produced errors), so fewer in
// parallel and one retry per shipment.
const RECOVER_CHUNK = 15;
const RECOVER_CONCURRENCY = 2;

async function recoverHistoryChunk(
  db: ReturnType<typeof getDb>,
  apiKey: string,
  userId: string,
  afterId: string | undefined,
): Promise<{ checked: number; recovered: number; failed: number; nextAfterId: string | null; total: number | null }> {
  const cutoff = new Date(Date.now() - RECOVERY_MIN_AGE_DAYS * 86_400_000).toISOString();
  const candidates = () =>
    db
      .selectFrom("shipments")
      .innerJoin("orders", "orders.id", "shipments.order_id")
      .where("orders.deleted_at", "is", null)
      .where("shipments.provider_tracker_id", "is not", null)
      .where("shipments.normalized_status", "=", "UNKNOWN")
      .where("shipments.tracking_number", "is not", null)
      .where((eb) => eb.or([eb("shipments.label_created_at", "is", null), eb("shipments.label_created_at", "<", cutoff)]));

  let query = candidates().selectAll("shipments").orderBy("shipments.id", "asc").limit(RECOVER_CHUNK);
  if (afterId) query = query.where("shipments.id", ">", afterId);
  const chunk = await query.execute();

  let total: number | null = null;
  if (!afterId) {
    const row = await candidates().select((eb) => eb.fn.countAll<number>().as("n")).executeTakeFirst();
    total = Number(row?.n ?? 0);
  }

  let recovered = 0;
  let failed = 0;
  for (let i = 0; i < chunk.length; i += RECOVER_CONCURRENCY) {
    await Promise.all(
      chunk.slice(i, i + RECOVER_CONCURRENCY).map(async (shipment) => {
        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            if ((await recoverShipmentHistory(db, apiKey, shipment, userId)) === "RECOVERED") recovered++;
            return;
          } catch (err) {
            if (attempt === 2) {
              failed++;
              console.error("recover history failed", shipment.id, err instanceof Error ? err.message : err);
            } else {
              await new Promise((r) => setTimeout(r, 1500));
            }
          }
        }
      }),
    );
  }
  return { checked: chunk.length, recovered, failed, nextAfterId: chunk.length === RECOVER_CHUNK ? chunk[chunk.length - 1]!.id : null, total };
}

shipmentsDashboardRoutes.post("/refresh-tracking", async (c) => {
  if (!c.env.EASYPOST_API_KEY) {
    return c.json({ error: "EASYPOST_NOT_CONFIGURED", message: "EasyPost is not configured on the server." }, 503);
  }
  const db = getDb(c.env.DB);
  const apiKey = c.env.EASYPOST_API_KEY;
  const user = c.get("user");
  const body = (await c.req.json().catch(() => null)) as {
    step?: string;
    afterId?: string;
    slice?: number;
    beforeId?: string;
    // Which of the two Shipped-tab buttons is finishing: "statuses" (Update
    // statuses) or, by default, "numbers" (Find tracking numbers).
    kind?: string;
    totals?: { checkedTracked?: number; checkedLabels?: number; newCount?: number; updatedCount?: number; recoveredCount?: number; failedSteps?: number; failedItems?: number };
  } | null;
  const common = { sliceCount: SEARCH_SLICE_COUNT, windowDays: SEARCH_WINDOW_DAYS };

  // Any unexpected failure comes back as JSON naming the real cause (the page
  // shows it) instead of a bare "Request failed (500)".
  try {
    if (body?.step === "resync") {
      const r = await resyncTrackedChunk(db, apiKey, typeof body.afterId === "string" ? body.afterId : undefined);
      return c.json({ ok: true, ...r, ...common });
    }

    if (body?.step === "recover") {
      const r = await recoverHistoryChunk(db, apiKey, user.id, typeof body.afterId === "string" ? body.afterId : undefined);
      return c.json({ ok: true, ...r });
    }

    if (body?.step === "partners") {
      const r = await fillBlankPartnersChunk({ db, apiKey, userId: user.id, afterId: typeof body.afterId === "string" ? body.afterId : undefined });
      return c.json({ ok: true, ...r, ...common });
    }

    if (body?.step === "search") {
      const slice = Number(body.slice);
      if (!Number.isInteger(slice) || slice < 0 || slice >= SEARCH_SLICE_COUNT) {
        return c.json({ error: "INVALID_INPUT", message: "slice is out of range." }, 400);
      }
      const candidates = await getBlankShippedCandidates(db);
      const r = await scanLabelSlice({
        db,
        apiKey,
        candidates,
        userId: user.id,
        sourceLabel: "Refresh tracking",
        slice,
        beforeId: typeof body.beforeId === "string" ? body.beforeId : undefined,
      });
      if (r.listError) return c.json({ error: "EASYPOST_LIST_FAILED", message: r.listError }, 502);
      return c.json({ ok: true, ...r, ...common });
    }

    if (body?.step === "finish") {
      const t = body.totals ?? {};
      const failedSteps = Number(t.failedSteps ?? 0);
      const failedItems = Number(t.failedItems ?? 0);
      const isStatusUpdate = body.kind === "statuses";
      const failures = failedSteps || failedItems ? ` ${failedSteps} step(s) and ${failedItems} tracker(s) failed.` : "";
      const detail = isStatusUpdate
        ? `Checked ${Number(t.checkedTracked ?? 0)} tracked shipment(s) — ${Number(t.updatedCount ?? 0)} status(es) updated, history recovered for ${Number(t.recoveredCount ?? 0)} older shipment(s).${failures}`
        : `Searched ${Number(t.checkedLabels ?? 0)} recent EasyPost label(s) — ${Number(t.newCount ?? 0) + Number(t.updatedCount ?? 0)} linked to a tracking number.${failures}`;
      await upsertJobRun(db, isStatusUpdate ? STATUS_UPDATE_JOB : NUMBER_SEARCH_JOB, {
        status: failedSteps ? "ERROR" : "SUCCESS",
        error: failedSteps ? `${failedSteps} step(s) failed` : undefined,
        detail,
      });
      return c.json({ ok: true, detail });
    }

    return c.json({ error: "INVALID_INPUT", message: 'step must be "resync", "recover", "partners", "search" or "finish".' }, 400);
  } catch (err) {
    console.error("refresh-tracking step failed", body?.step, err);
    return c.json(
      { error: "STEP_FAILED", message: `The "${body?.step}" step failed: ${err instanceof Error ? err.message : String(err)}` },
      500,
    );
  }
});

// Backs the two persistent "Last …" indicators — durable across page loads and
// staff shifts, unlike a toast only the clicking user would see. `lastRunAt` /
// `lastDetail` are the tracking-number search (kept under their original names);
// `statusUpdate` is the new Update statuses button (2026-10-21).
shipmentsDashboardRoutes.get("/sync-status", async (c) => {
  const db = getDb(c.env.DB);
  const runs = await db.selectFrom("job_runs").selectAll().where("job_name", "in", [NUMBER_SEARCH_JOB, STATUS_UPDATE_JOB]).execute();
  const numbers = runs.find((r) => r.job_name === NUMBER_SEARCH_JOB);
  const statuses = runs.find((r) => r.job_name === STATUS_UPDATE_JOB);
  return c.json({
    lastRunAt: numbers?.last_run_at ?? null,
    lastDetail: numbers?.last_detail ?? null,
    statusUpdate: { lastRunAt: statuses?.last_run_at ?? null, lastDetail: statuses?.last_detail ?? null },
  });
});
