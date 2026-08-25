import { Hono } from "hono";
import type { Kysely } from "kysely";
import { getDb } from "../db/client";
import { currentCentralDateKey } from "../lib/centralTime";
import { groupOrdersForShipping } from "../lib/shipmentGrouping";
import { formatBillToName } from "../lib/nameParsing";
import { matchOrderForRecipient, linkOrderToTracker, getPreShipmentCandidates, getBlankShippedCandidates } from "../lib/shipmentAutoLink";
import { getTracker, listPurchasedShipments, EasyPostError } from "../lib/easypost";
import { normalizeEasyPostStatus } from "../lib/shipmentStatus";
import { applyTrackerSnapshot } from "../lib/shipmentSync";
import { TERMINAL_SHIPMENT_STATUSES } from "../jobs/easypostReconciliation";
import { upsertJobRun } from "../lib/jobRuns";
import { requireAuth, type AppEnv } from "../middleware/auth";
import type { Database, Order, OrderCategory } from "../db/types";

export const shipmentsDashboardRoutes = new Hono<AppEnv>();
shipmentsDashboardRoutes.use("*", requireAuth);

const LIST_LIMIT = 500;

// Both name columns get the "Legacy_" prefix for a Legacy order — "Ship
// To - Name" matches the real bulk shipping report's Delivery Address/Name
// convention (worker/lib/bulkShippingReport.ts); that report's own
// "Bill To" equivalent (Invoice Address/Name) is always a fixed company
// name, not a per-order one, so there's no verified precedent for "Bill To"
// specifically — prefixing it the same way keeps every name field on a
// Legacy order consistently flagged rather than leaving one arbitrarily
// unmarked.
function shipToName(order: Pick<Order, "shipping_recipient_name" | "category">): string {
  return order.category === "LEGACY" ? `Legacy_${order.shipping_recipient_name}` : order.shipping_recipient_name;
}

// purchaser_name is stored "Last, First Middle" (see nameParsing.ts) —
// reformatted to "First Middle Last" to match the real Masterlist
// reference's own "Bill To - Name" column structure (confirmed against
// the user's actual spreadsheet), then Legacy_-prefixed the same way
// every other name field on a Legacy order already is.
function billToName(category: OrderCategory | null, name: string): string {
  const formatted = formatBillToName(name);
  return category === "LEGACY" ? `Legacy_${formatted}` : formatted;
}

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
// explicit request to match their internal tracking workbook — "Ship To"
// fields always carry the "Legacy_" name prefix (Delivery Address/Name
// convention), "Bill To" (purchaser) never does. shipping_recipient_source/
// beneficiary_last_name are needed for groupOrdersForShipping (Shipped
// tab's "Combined/Individual" column), not rendered directly themselves.
const COMMON_ORDER_COLUMNS = [
  "orders.purchaser_name",
  "orders.shipping_recipient_name",
  "orders.shipping_recipient_source",
  "orders.beneficiary_last_name",
  "orders.category",
  "orders.primary_street_address",
  "orders.city",
  "orders.state",
  "orders.zip",
  "orders.primary_phone_raw",
  "orders.special_comments",
] as const;

function withCommonNames<T extends { purchaser_name: string | null; shipping_recipient_name: string; category: OrderCategory | null }>(
  row: T,
) {
  return {
    ...row,
    billToName: billToName(row.category, row.purchaser_name ?? row.shipping_recipient_name),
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
export async function buildForShippingPayload(db: Kysely<Database>) {
  const orders = await db
    .selectFrom("orders")
    .selectAll()
    .where("order_status", "in", ["ON_HOLD", "READY_TO_SHIP", "BATCHED"])
    .orderBy("eligible_ship_at", "asc")
    .limit(LIST_LIMIT)
    .execute();

  const todayDateKey = currentCentralDateKey();

  return {
    todayDateKey,
    total: orders.length,
    orders: orders.map((o) => ({
      ...withCommonNames(o),
      ...withShippingCountdown(o.eligible_ship_at, todayDateKey),
    })),
  };
}

shipmentsDashboardRoutes.get("/for-shipping", async (c) => c.json(await buildForShippingPayload(getDb(c.env.DB))));

export async function buildShippedPayload(db: Kysely<Database>) {
  const rows = await db
    .selectFrom("shipments")
    .innerJoin("orders", "orders.id", "shipments.order_id")
    .select([
      "orders.id as orderId",
      "shipments.id as shipmentId",
      "orders.contract_number",
      "orders.sale_date",
      "shipments.label_created_at",
      "shipments.carrier",
      "shipments.tracking_number",
      "shipments.normalized_status",
      "shipments.sync_flag",
      "orders.invoice_sent",
      ...COMMON_ORDER_COLUMNS,
    ])
    // Return-to-sender shipments move to Removed/Cancelled instead — "deben
    // de salir... de shipped" (they exit Shipped once returned).
    .where("shipments.normalized_status", "!=", "RETURN_TO_SENDER")
    .orderBy("shipments.label_created_at", "desc")
    .limit(LIST_LIMIT)
    .execute();

  // Combined/Individual, computed the same way as the actual generated
  // reports (worker/lib/shipmentGrouping.ts) — grouped per category, since
  // that's how the real bucketing works (worker/routes/shippingBatches.ts).
  // groupOrdersForShipping preserves input order, so results zip back up
  // 1:1 with each category's filtered subset.
  const combinedByRowIndex = new Map<number, boolean>();
  for (const category of ["SMART", "LEGACY"] as const) {
    const indexed = rows.map((r, i) => ({ r, i })).filter(({ r }) => r.category === category);
    const grouped = groupOrdersForShipping(indexed.map(({ r }) => r));
    grouped.forEach((g, gi) => {
      const originalIndex = indexed[gi]?.i;
      if (originalIndex !== undefined) combinedByRowIndex.set(originalIndex, g.isCombined);
    });
  }

  return rows.map((r, i) => ({
    ...withCommonNames(r),
    combinedIndividual: combinedByRowIndex.get(i) ? "Combined" : "Individual",
  }));
}

shipmentsDashboardRoutes.get("/shipped", async (c) => c.json(await buildShippedPayload(getDb(c.env.DB))));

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
    .orderBy("shipments.last_synced_at", "desc")
    .limit(LIST_LIMIT)
    .execute();
}

shipmentsDashboardRoutes.get("/tracking", async (c) => c.json(await buildTrackingPayload(getDb(c.env.DB))));

// Union of explicitly CANCELED orders and shipments that came back
// RETURN_TO_SENDER — "en removed and cancel deben de salir todas las ordenes
// de shipped" (once a shipment is returned, it exits Shipped/Tracking and
// surfaces here instead). Two different shapes (an order with no shipment at
// all vs. an order+shipment pair), so they're queried separately and merged
// by order id in application code rather than forced into one SQL UNION.
export async function buildRemovedCancelledPayload(db: Kysely<Database>) {
  const todayDateKey = currentCentralDateKey();

  const [canceledOrders, returnedRows] = await Promise.all([
    db.selectFrom("orders").selectAll().where("order_status", "=", "CANCELED").orderBy("updated_at", "desc").limit(LIST_LIMIT).execute(),
    db
      .selectFrom("shipments")
      .innerJoin("orders", "orders.id", "shipments.order_id")
      .selectAll("orders")
      .where("shipments.normalized_status", "=", "RETURN_TO_SENDER")
      .orderBy("shipments.last_synced_at", "desc")
      .limit(LIST_LIMIT)
      .execute(),
  ]);

  const byId = new Map<string, Order>();
  for (const o of [...canceledOrders, ...returnedRows]) byId.set(o.id, o);

  return Array.from(byId.values()).map((o) => ({
    ...withCommonNames(o),
    ...withShippingCountdown(o.eligible_ship_at, todayDateKey),
  }));
}

shipmentsDashboardRoutes.get("/removed-cancelled", async (c) => c.json(await buildRemovedCancelledPayload(getDb(c.env.DB))));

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
// shipment — invisible to a single page. 10 pages (1000 shipments) is a
// deliberate bound, not exhaustive: a manual, user-initiated click can
// afford a few seconds and several EasyPost calls, but not an unbounded
// crawl of the whole account history.
const MAX_SEARCH_PAGES = 10;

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
      ({ shipments: recentShipments, has_more: hasMore } = await listPurchasedShipments(apiKey, 100, beforeId));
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
