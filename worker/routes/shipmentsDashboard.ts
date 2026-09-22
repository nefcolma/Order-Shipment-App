import { Hono } from "hono";
import type { Context } from "hono";
import type { Kysely } from "kysely";
import { getDb } from "../db/client";
import { currentCentralDateKey } from "../lib/centralTime";
import { groupOrdersForShipping } from "../lib/shipmentGrouping";
import { matchOrderForRecipient, linkOrderToTracker, getPreShipmentCandidates, getBlankShippedCandidates } from "../lib/shipmentAutoLink";
import { getTracker, listPurchasedShipments, EasyPostError } from "../lib/easypost";
import { normalizeEasyPostStatus } from "../lib/shipmentStatus";
import { applyTrackerSnapshot } from "../lib/shipmentSync";
import { TERMINAL_SHIPMENT_STATUSES } from "../jobs/easypostReconciliation";
import { upsertJobRun } from "../lib/jobRuns";
import { requireAuth, type AppEnv } from "../middleware/auth";
import type { Database, Order, OrderCategory, NormalizedShipmentStatus } from "../db/types";

export const shipmentsDashboardRoutes = new Hono<AppEnv>();
shipmentsDashboardRoutes.use("*", requireAuth);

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
// Deliberately just these 3 statuses, matching the frontend's own
// StatusFilter type exactly (src/pages/ShipmentsDashboardPage.tsx) — not
// the full NormalizedShipmentStatus enum, which also has IN_TRANSIT/
// OUT_FOR_DELIVERY/RETURN_TO_SENDER/DELIVERY_EXCEPTION/CANCELED.
const FILTERABLE_STATUSES = ["PRE_TRANSIT", "DELIVERED", "UNKNOWN"] as const;

export interface DashboardFilters {
  group?: "SMART" | "LEGACY" | "GENERAL";
  state?: string; // a specific 2-letter state, or "OTHERS" for everything outside PRIMARY_STATES
  status?: NormalizedShipmentStatus;
  search?: string;
}

export function parseDashboardFilters(c: Context): DashboardFilters {
  const q = c.req.query();
  return {
    group: q.group === "SMART" || q.group === "LEGACY" || q.group === "GENERAL" ? q.group : undefined,
    state: q.state || undefined,
    status: (FILTERABLE_STATUSES as readonly string[]).includes(q.status ?? "") ? (q.status as NormalizedShipmentStatus) : undefined,
    search: q.search?.trim() || undefined,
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
export async function buildForShippingPayload(db: Kysely<Database>, filters: DashboardFilters = {}) {
  let query = db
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
    )
    .where("order_status", "in", ["ON_HOLD", "READY_TO_SHIP", "BATCHED"])
    .where("deleted_at", "is", null);
  if (filters.group === "GENERAL") query = query.where("category", "is", null);
  else if (filters.group) query = query.where("category", "=", filters.group);
  if (filters.state === "OTHERS") query = query.where("state", "not in", [...PRIMARY_STATES]);
  else if (filters.state) query = query.where("state", "=", filters.state);
  if (filters.search) {
    const term = likeTerm(filters.search);
    const tokens = nameSearchTokens(filters.search);
    query = query.where((eb) =>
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

  const orders = await query.orderBy("eligible_ship_at", "asc").limit(LIST_LIMIT).execute();

  // total/readyToBatchCount are always computed from the *unfiltered* full
  // set (a fresh, separate count query) — these drive the page-header "N
  // ready to batch" hint and must never shift just because a display filter
  // is active, or the button's own eligibility count would misleadingly
  // seem to change based on what's currently shown on screen.
  const [{ total }, { readyToBatch }] = await Promise.all([
    db
      .selectFrom("orders")
      .select((eb) => eb.fn.countAll<number>().as("total"))
      .where("order_status", "in", ["ON_HOLD", "READY_TO_SHIP", "BATCHED"])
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

  const todayDateKey = currentCentralDateKey();

  return {
    todayDateKey,
    total: Number(total),
    readyToBatchCount: Number(readyToBatch),
    orders: orders.map((o) => ({
      ...withCommonNames(o),
      ...withShippingCountdown(o.eligible_ship_at, todayDateKey),
      isSplitShipment: Boolean(o.hasShipment),
    })),
  };
}

shipmentsDashboardRoutes.get("/for-shipping", async (c) => c.json(await buildForShippingPayload(getDb(c.env.DB), parseDashboardFilters(c))));

export async function buildShippedPayload(db: Kysely<Database>, filters: DashboardFilters = {}) {
  let query = db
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
      "orders.invoice_sent",
      // Drives the split-shipment highlight (see SPLIT_SHIPMENT_STATUSES):
      // a shipped row whose order is still in a pre-shipment status means
      // one component has shipped while another is still pending.
      "orders.order_status",
      // Manual per-order correction from the "Add Order" page
      // (worker/routes/orders.ts) — checked first, below, before falling
      // back to the usual tracking-number/prediction logic.
      "orders.combined_override",
      // Real Odoo invoice number, once matched (Invoices page, "Matched
      // Order" column) — a scalar subquery rather than a LEFT JOIN so an
      // order that somehow ended up with more than one invoice row
      // pointing at it (e.g. a corrected re-issue) can never duplicate
      // this table's own rows; `orderBy` inside picks the most recent one
      // deterministically instead of leaving it to whichever row the
      // planner happens to return first.
      (eb) =>
        eb
          .selectFrom("invoices")
          .select("invoices.invoice_number")
          .whereRef("invoices.order_id", "=", "orders.id")
          .orderBy("invoices.invoice_date", "desc")
          .limit(1)
          .as("invoiceNumber"),
      ...COMMON_ORDER_COLUMNS,
    ])
    // Return-to-sender shipments move to Removed/Cancelled instead — "deben
    // de salir... de shipped" (they exit Shipped once returned).
    .where("shipments.normalized_status", "!=", "RETURN_TO_SENDER")
    .where("orders.deleted_at", "is", null);

  if (filters.group === "GENERAL") query = query.where("orders.category", "is", null);
  else if (filters.group) query = query.where("orders.category", "=", filters.group);
  if (filters.state === "OTHERS") query = query.where("orders.state", "not in", [...PRIMARY_STATES]);
  else if (filters.state) query = query.where("orders.state", "=", filters.state);
  if (filters.status) query = query.where("shipments.normalized_status", "=", filters.status);
  if (filters.search) {
    const term = likeTerm(filters.search);
    const tokens = nameSearchTokens(filters.search);
    query = query.where((eb) =>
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

  const rows = await query.orderBy("shipments.label_created_at", "desc").limit(LIST_LIMIT).execute();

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
  const allShippedForGrouping = await db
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
    .where("shipments.normalized_status", "!=", "RETURN_TO_SENDER")
    .where("orders.deleted_at", "is", null)
    .execute();

  // Keyed by the real order id, not array position — found 2026-09-11:
  // groupOrdersForShipping's output isn't guaranteed to stay in the same
  // order as the input array it's given whenever 3+ orders of different
  // households are interleaved (it clusters by address, not by input
  // position), so a positional `grouped[gi] <-> indexed[gi]` correspondence
  // would silently mismatch rows to the wrong Combined/Individual result.
  const combinedByOrderId = new Map<string, boolean>();
  for (const category of ["SMART", "LEGACY"] as const) {
    const grouped = groupOrdersForShipping(allShippedForGrouping.filter((r) => r.category === category));
    for (const g of grouped) combinedByOrderId.set(g.order.orderId, g.isCombined);
  }

  return rows.map((r) => ({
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
  }));
}

shipmentsDashboardRoutes.get("/shipped", async (c) => c.json(await buildShippedPayload(getDb(c.env.DB), parseDashboardFilters(c))));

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
// Three different row shapes, so queried separately and merged by order id
// in application code rather than forced into one SQL UNION.
export async function buildRemovedCancelledPayload(db: Kysely<Database>, filters: DashboardFilters = {}) {
  const todayDateKey = currentCentralDateKey();

  let canceledQuery = db
    .selectFrom("orders")
    .selectAll()
    .where("order_status", "=", "CANCELED")
    .where("deleted_at", "is", null);
  let returnedQuery = db
    .selectFrom("shipments")
    .innerJoin("orders", "orders.id", "shipments.order_id")
    .selectAll("orders")
    .where("shipments.normalized_status", "=", "RETURN_TO_SENDER")
    .where("orders.deleted_at", "is", null);
  let softCancelledQuery = db
    .selectFrom("orders")
    .selectAll()
    .where("deleted_at", "is not", null)
    .where("soft_delete_kind", "=", "CANCELLED");

  if (filters.group === "GENERAL") {
    canceledQuery = canceledQuery.where("category", "is", null);
    returnedQuery = returnedQuery.where("orders.category", "is", null);
    softCancelledQuery = softCancelledQuery.where("category", "is", null);
  } else if (filters.group) {
    canceledQuery = canceledQuery.where("category", "=", filters.group);
    returnedQuery = returnedQuery.where("orders.category", "=", filters.group);
    softCancelledQuery = softCancelledQuery.where("category", "=", filters.group);
  }
  if (filters.state === "OTHERS") {
    canceledQuery = canceledQuery.where("state", "not in", [...PRIMARY_STATES]);
    returnedQuery = returnedQuery.where("orders.state", "not in", [...PRIMARY_STATES]);
    softCancelledQuery = softCancelledQuery.where("state", "not in", [...PRIMARY_STATES]);
  } else if (filters.state) {
    canceledQuery = canceledQuery.where("state", "=", filters.state);
    returnedQuery = returnedQuery.where("orders.state", "=", filters.state);
    softCancelledQuery = softCancelledQuery.where("state", "=", filters.state);
  }
  if (filters.search) {
    const term = likeTerm(filters.search);
    const tokens = nameSearchTokens(filters.search);
    // Same OR-of-(number, all-name-tokens) shape as the other two tabs,
    // applied to each of this tab's three source queries.
    canceledQuery = canceledQuery.where((eb) =>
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
    returnedQuery = returnedQuery.where((eb) =>
      eb.or([
        eb("orders.contract_number", "like", term),
        ...(tokens.length
          ? [
              eb.and(tokens.map((t) => eb("orders.shipping_recipient_name", "like", likeTerm(t)))),
              eb.and(tokens.map((t) => eb("orders.purchaser_name", "like", likeTerm(t)))),
            ]
          : []),
      ]),
    );
    softCancelledQuery = softCancelledQuery.where((eb) =>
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

  const [canceledOrders, returnedRows, softCancelledOrders] = await Promise.all([
    canceledQuery.orderBy("updated_at", "desc").limit(LIST_LIMIT).execute(),
    returnedQuery.orderBy("shipments.last_synced_at", "desc").limit(LIST_LIMIT).execute(),
    softCancelledQuery.orderBy("deleted_at", "desc").limit(LIST_LIMIT).execute(),
  ]);

  const canRestoreIds = new Set(softCancelledOrders.map((o) => o.id));
  const byId = new Map<string, Order>();
  for (const o of [...canceledOrders, ...returnedRows, ...softCancelledOrders]) byId.set(o.id, o);

  return Array.from(byId.values()).map((o) => ({
    ...withCommonNames(o),
    ...withShippingCountdown(o.eligible_ship_at, todayDateKey),
    canRestore: canRestoreIds.has(o.id),
  }));
}

shipmentsDashboardRoutes.get("/removed-cancelled", async (c) => c.json(await buildRemovedCancelledPayload(getDb(c.env.DB), parseDashboardFilters(c))));

/**
 * Real gap reported 2026-09-07: search is scoped to whichever tab is on
 * screen (each tab is its own query, its own LIST_LIMIT) — a term that
 * matches a real order sitting in a *different* tab (e.g. an already-
 * Shipped order searched from For Shipping) correctly returns zero results
 * there, which reads as "the order doesn't exist" even though it does.
 * Called only when the active tab's own search already came back empty,
 * so this never doubles the normal per-keystroke query load. Reuses the
 * exact same build*Payload functions every tab's own endpoint already
 * calls — never a second, independently-drifting copy of the match
 * predicate (the exact bug class this app has hit more than once before).
 */
export async function buildLocatePayload(db: Kysely<Database>, q: string) {
  const [forShipping, shipped, removedCancelled] = await Promise.all([
    buildForShippingPayload(db, { search: q }),
    buildShippedPayload(db, { search: q }),
    buildRemovedCancelledPayload(db, { search: q }),
  ]);
  return {
    forShipping: forShipping.orders.length > 0,
    shipped: shipped.length > 0,
    removedCancelled: removedCancelled.length > 0,
  };
}

shipmentsDashboardRoutes.get("/locate", async (c) => {
  const q = (c.req.query("q") ?? "").trim();
  if (!q) return c.json({ forShipping: false, shipped: false, removedCancelled: false });
  return c.json(await buildLocatePayload(getDb(c.env.DB), q));
});

/**
 * Part 1 of the manual sync: re-fetches every in-flight shipment's status
 * directly from EasyPost (ignores the reconciliation Cron's staleness
 * threshold — a manual click means "check right now"), flagging any that
 * actually changed. Shared by both POST /sync-now (For Shipping/Tracking)
 * and POST /refresh-tracking (Shipped) — the latter only wants this half,
 * since Shipped already only lists orders that have a shipment, so
 * "search for a new label" (part 2 below) has nothing to add there.
 */
async function resyncTrackedShipments(db: ReturnType<typeof getDb>, apiKey: string): Promise<{ checked: number; updated: number }> {
  const inFlightShipments = await db
    .selectFrom("shipments")
    .selectAll()
    .where("provider_tracker_id", "is not", null)
    .where("normalized_status", "not in", TERMINAL_SHIPMENT_STATUSES as never[])
    .execute();

  let updated = 0;
  for (const shipment of inFlightShipments) {
    try {
      const tracker = await getTracker(apiKey, shipment.provider_tracker_id!);
      const beforeStatus = shipment.normalized_status;
      const { updated: statusApplied } = await applyTrackerSnapshot(db, shipment, tracker);
      if (statusApplied && normalizeEasyPostStatus(tracker.status) !== beforeStatus) {
        await db.updateTable("shipments").set({ sync_flag: "UPDATED" }).where("id", "=", shipment.id).execute();
        updated++;
      }
    } catch {
      continue; // one bad tracker shouldn't abort the rest of the sync
    }
  }
  return { checked: inFlightShipments.length, updated };
}

// How many pages of 100 recently-purchased EasyPost shipments a manual
// sync will page through looking for a match, at most. Found via a real
// production case: this EasyPost account is shared with an unrelated,
// much higher-volume operation (see the EasyPost shipment-visibility
// investigation elsewhere in this doc), so a real Smart Cremation label
// bought 10 days before staff got around to marking the order shipped
// locally had already been pushed to roughly the 900th-most-recent
// shipment — invisible to a single page.
//
// Raised from 10 to 100 pages (1,000 → 10,000 shipments within the search
// window below) 2026-09-08, explicit user request ("aumentar el
// alcance"). Safe to raise this much now for two reasons the original
// 10-page bound predates: (1) this account is on Workers Paid (see
// CLAUDE.md's plan-limits note) — 100 EasyPost fetch calls is nowhere
// near the 10,000-subrequest-per-invocation ceiling, and Cloudflare's own
// docs confirm no hard wall-clock duration limit for an HTTP-triggered
// Worker as long as the client stays connected; (2) the loop below
// already exits the moment every candidate resolves
// (`remainingCandidates.length > 0`), so raising the ceiling costs
// nothing extra for the common case where a match is found early — the
// added depth is only ever spent on the genuinely-hard-to-find labels
// this change exists to reach. 100 is EasyPost's own documented max
// page_size (confirmed against their API docs), so page size can't be
// raised further to cut round trips — pages is the only lever on this
// axis.
const MAX_SEARCH_PAGES = 100;

// Real root cause found 2026-09-08, *after* the page-count raise above
// still found nothing for several real stuck orders: EasyPost's own docs
// confirm `start_datetime` (an undocumented-in-our-code parameter until
// now) defaults to 1 month ago when omitted — listPurchasedShipments was
// *always* silently scoped to the last 30 days, no matter how many pages
// were requested. Confirmed directly against real production: a full
// 30-day search covered the account's *entire* available history in that
// window (1,693 shipments, `has_more: false` — not a page-limit cutoff)
// and still matched nothing, meaning the real labels for those specific
// orders were purchased more than 30 days ago. 180 days (~6 months)
// measured against this account's real 30-day volume (1,693, ≈56/day)
// projects to roughly 10,000 shipments — right at the MAX_SEARCH_PAGES
// ceiling above, which is why both were raised together in this same
// pass rather than the page count alone.
const SEARCH_WINDOW_DAYS = 180;

/**
 * Actively lists recently-purchased EasyPost shipments and attempts the
 * same recipient match the webhook's auto-link path uses, for labels
 * bought outside this app whose webhook event hasn't arrived yet. Takes
 * its candidate order list from the caller so each button can scope it
 * appropriately: "Sync now" passes both pre-shipment and blank-shipped
 * orders, "Refresh tracking" passes only the blank-shipped ones already
 * visible on the Shipped tab it lives on. Pages through up to
 * MAX_SEARCH_PAGES pages, stopping early once every candidate has been
 * matched or EasyPost reports no more pages.
 */
async function searchForNewLabels(
  db: ReturnType<typeof getDb>,
  apiKey: string,
  userId: string,
  candidates: Order[],
  sourceLabel: "Sync now" | "Refresh tracking",
): Promise<{ checked: number; newCount: number; updatedCount: number; listError?: string; pageLimitReached?: boolean }> {
  const knownTrackers = await db.selectFrom("shipments").select("provider_tracker_id").where("provider_tracker_id", "is not", null).execute();
  const knownTrackerIds = new Set(knownTrackers.map((r) => r.provider_tracker_id));

  let newCount = 0;
  let updatedCount = 0;
  let checked = 0;
  let remainingCandidates = candidates;
  let beforeId: string | undefined;
  let page = 0;

  for (; page < MAX_SEARCH_PAGES && remainingCandidates.length > 0; page++) {
    let recentShipments: Awaited<ReturnType<typeof listPurchasedShipments>>["shipments"];
    let hasMore: boolean;
    try {
      ({ shipments: recentShipments, has_more: hasMore } = await listPurchasedShipments(apiKey, 100, beforeId, SEARCH_WINDOW_DAYS));
    } catch (err) {
      const message = err instanceof EasyPostError ? JSON.stringify(err.body) : "Could not reach EasyPost.";
      return { checked, newCount, updatedCount, listError: message };
    }
    if (recentShipments.length === 0) break;
    checked += recentShipments.length;

    for (const epShipment of recentShipments) {
      const tracker = epShipment.tracker;
      if (!tracker || knownTrackerIds.has(tracker.id) || !epShipment.to_address) continue;

      const matchedOrder = matchOrderForRecipient(remainingCandidates, epShipment.to_address);
      if (!matchedOrder) continue;

      const linked = await linkOrderToTracker(
        db,
        matchedOrder,
        tracker,
        { eventId: null, eventType: "manual_sync", eventTime: new Date().toISOString() },
        { userId, reason: `Found via manual '${sourceLabel}' — matched by recipient name + delivery address.` },
      );
      if (linked) {
        knownTrackerIds.add(tracker.id);
        remainingCandidates = remainingCandidates.filter((c) => c.id !== matchedOrder.id);
        if (linked.wasNew) newCount++;
        else updatedCount++;
      }
    }

    beforeId = recentShipments[recentShipments.length - 1]!.id;
    if (!hasMore) break;
  }

  // Not every candidate got resolved and the page budget (not EasyPost
  // running out of pages) is why the loop stopped — surfaced to the
  // caller/UI rather than silently reporting "0 new" as if the search
  // were exhaustive.
  const pageLimitReached = page >= MAX_SEARCH_PAGES && remainingCandidates.length > 0;
  return { checked, newCount, updatedCount, pageLimitReached };
}

// Manual "Sync now" — an on-demand pull complementing the real-time
// webhook (worker/routes/webhooksEasypost.ts) and the periodic
// reconciliation Cron (worker/jobs/easypostReconciliation.ts), for staff
// who don't want to wait. Runs both halves: resyncs tracked shipments'
// status, and actively searches for labels bought outside this app
// against every order that could still use one — both pre-shipment (For
// Shipping) and blank-shipped (a manual placeholder in Shipped/Tracking
// still missing its tracking number). Records a shared
// "manual_easypost_sync" job_runs entry (reusing the same
// freshness-tracking helper the Cron jobs use) with checked counts in the
// detail, so "did this actually run" has a real, persistent answer even
// when nothing changed — not just a toast that can be missed.
shipmentsDashboardRoutes.post("/sync-now", async (c) => {
  if (!c.env.EASYPOST_API_KEY) {
    return c.json({ error: "EASYPOST_NOT_CONFIGURED" }, 503);
  }
  const db = getDb(c.env.DB);
  const apiKey = c.env.EASYPOST_API_KEY;
  const user = c.get("user");

  const [tracked, preShipment, blankShipped] = await Promise.all([
    resyncTrackedShipments(db, apiKey),
    getPreShipmentCandidates(db),
    getBlankShippedCandidates(db),
  ]);
  const candidateById = new Map<string, Order>();
  for (const o of [...preShipment, ...blankShipped]) candidateById.set(o.id, o);
  const search = await searchForNewLabels(db, apiKey, user.id, Array.from(candidateById.values()), "Sync now");

  await upsertJobRun(db, "manual_easypost_sync", {
    status: search.listError ? "ERROR" : "SUCCESS",
    error: search.listError,
    detail: `Checked ${tracked.checked} tracked shipment(s) + ${search.checked} recent EasyPost label(s) — ${search.newCount} new, ${tracked.updated + search.updatedCount} updated.${search.pageLimitReached ? " (stopped at the search limit — some orders may not have been checked.)" : ""}`,
  });

  return c.json({
    ok: true,
    newCount: search.newCount,
    updatedCount: tracked.updated + search.updatedCount,
    checkedTracked: tracked.checked,
    checkedRecent: search.checked,
    listError: search.listError,
    pageLimitReached: search.pageLimitReached,
  });
});

// Narrower manual action for the Shipped tab: re-checks the status of
// shipments already tracked there (part 1), AND actively searches for a
// label match for any row still missing a tracking number (a manual
// "mark as shipped" placeholder) — scoped to blank-shipped candidates
// only, since that's the entire universe of "still needs a label" rows
// visible on this tab (pre-shipment For Shipping orders aren't shown here
// and so aren't included). Shares the same "manual_easypost_sync"
// freshness record as /sync-now.
shipmentsDashboardRoutes.post("/refresh-tracking", async (c) => {
  if (!c.env.EASYPOST_API_KEY) {
    return c.json({ error: "EASYPOST_NOT_CONFIGURED" }, 503);
  }
  const db = getDb(c.env.DB);
  const apiKey = c.env.EASYPOST_API_KEY;
  const user = c.get("user");

  const [tracked, blankShipped] = await Promise.all([resyncTrackedShipments(db, apiKey), getBlankShippedCandidates(db)]);
  const search = await searchForNewLabels(db, apiKey, user.id, blankShipped, "Refresh tracking");

  await upsertJobRun(db, "manual_easypost_sync", {
    status: search.listError ? "ERROR" : "SUCCESS",
    error: search.listError,
    detail: `Checked ${tracked.checked} tracked shipment(s) + ${search.checked} recent EasyPost label(s) — ${tracked.updated + search.updatedCount} updated.${search.pageLimitReached ? " (stopped at the search limit — some orders may not have been checked.)" : ""}`,
  });

  return c.json({
    ok: true,
    updatedCount: tracked.updated + search.updatedCount,
    checkedTracked: tracked.checked,
    checkedRecent: search.checked,
    listError: search.listError,
    pageLimitReached: search.pageLimitReached,
  });
});

// Backs the persistent "Last synced" indicator — durable across page
// loads and staff shifts, unlike a toast only the clicking user would see.
shipmentsDashboardRoutes.get("/sync-status", async (c) => {
  const db = getDb(c.env.DB);
  const jobRun = await db.selectFrom("job_runs").selectAll().where("job_name", "=", "manual_easypost_sync").executeTakeFirst();
  return c.json({ lastRunAt: jobRun?.last_run_at ?? null, lastDetail: jobRun?.last_detail ?? null });
});
