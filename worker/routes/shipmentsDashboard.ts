import { Hono } from "hono";
import { getDb } from "../db/client";
import { currentCentralDateKey } from "../lib/centralTime";
import { groupOrdersForShipping } from "../lib/shipmentGrouping";
import { matchOrderForRecipient, linkOrderToTracker } from "../lib/shipmentAutoLink";
import { getTracker, listPurchasedShipments, EasyPostError } from "../lib/easypost";
import { normalizeEasyPostStatus } from "../lib/shipmentStatus";
import { applyTrackerSnapshot } from "../lib/shipmentSync";
import { TERMINAL_SHIPMENT_STATUSES } from "../jobs/easypostReconciliation";
import { requireAuth, type AppEnv } from "../middleware/auth";
import type { Order, OrderCategory } from "../db/types";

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

function billToName(category: OrderCategory | null, name: string): string {
  return category === "LEGACY" ? `Legacy_${name}` : name;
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
shipmentsDashboardRoutes.get("/for-shipping", async (c) => {
  const db = getDb(c.env.DB);
  const orders = await db
    .selectFrom("orders")
    .selectAll()
    .where("order_status", "in", ["ON_HOLD", "READY_TO_SHIP", "BATCHED"])
    .orderBy("eligible_ship_at", "asc")
    .limit(LIST_LIMIT)
    .execute();

  const todayDateKey = currentCentralDateKey();

  return c.json({
    todayDateKey,
    total: orders.length,
    orders: orders.map((o) => ({
      ...withCommonNames(o),
      ...withShippingCountdown(o.eligible_ship_at, todayDateKey),
    })),
  });
});

shipmentsDashboardRoutes.get("/shipped", async (c) => {
  const db = getDb(c.env.DB);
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

  return c.json(
    rows.map((r, i) => ({
      ...withCommonNames(r),
      combinedIndividual: combinedByRowIndex.get(i) ? "Combined" : "Individual",
      // No invoice/billing data anywhere in this app yet (Milestone 7 —
      // invoices/Odoo reconciliation — isn't built), shown honestly as
      // unavailable rather than faked.
      invoice: null,
    })),
  );
});

// Deliberately just 3 columns per explicit user instruction ("Tracking debe
// ser más simplificado, solo deben aparecer 3 columnas: Order Number,
// Tracking Reference y Status") — Tracking Reference is the same underlying
// value as Shipped's "Tracking Number" (auto-fills the moment that field is
// set, since both read from `shipments.tracking_number` directly; no
// separate column or sync needed). Also excludes RETURN_TO_SENDER, same as
// /shipped, so a returned shipment consistently disappears from both at once.
shipmentsDashboardRoutes.get("/tracking", async (c) => {
  const db = getDb(c.env.DB);
  const rows = await db
    .selectFrom("shipments")
    .innerJoin("orders", "orders.id", "shipments.order_id")
    .select([
      "shipments.id as shipmentId",
      "orders.contract_number as orderNumber",
      "shipments.tracking_number as trackingReference",
      "shipments.normalized_status as status",
      "shipments.sync_flag",
    ])
    .where("shipments.normalized_status", "!=", "RETURN_TO_SENDER")
    .orderBy("shipments.last_synced_at", "desc")
    .limit(LIST_LIMIT)
    .execute();
  return c.json(rows);
});

// Union of explicitly CANCELED orders and shipments that came back
// RETURN_TO_SENDER — "en removed and cancel deben de salir todas las ordenes
// de shipped" (once a shipment is returned, it exits Shipped/Tracking and
// surfaces here instead). Two different shapes (an order with no shipment at
// all vs. an order+shipment pair), so they're queried separately and merged
// by order id in application code rather than forced into one SQL UNION.
shipmentsDashboardRoutes.get("/removed-cancelled", async (c) => {
  const db = getDb(c.env.DB);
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

  return c.json(
    Array.from(byId.values()).map((o) => ({
      ...withCommonNames(o),
      ...withShippingCountdown(o.eligible_ship_at, todayDateKey),
    })),
  );
});

/**
 * Manual "Sync now" — an on-demand pull complementing the real-time
 * webhook (worker/routes/webhooksEasypost.ts) and the periodic
 * reconciliation Cron (worker/jobs/easypostReconciliation.ts), for staff
 * who don't want to wait: (1) resyncs every in-flight shipment's status
 * directly (ignores the Cron's staleness threshold — a manual click means
 * "check right now"), and (2) actively lists recently-purchased EasyPost
 * shipments and attempts the same recipient match the webhook's auto-link
 * path uses, for labels bought outside this app whose webhook event
 * hasn't arrived yet. Every shipment this sync actually changes gets a
 * persistent `sync_flag` ('NEW' for a first-time auto-link, 'UPDATED' for
 * a status/tracking-number change on an already-known one) so staff can
 * see what changed without having been the one watching the click happen.
 */
shipmentsDashboardRoutes.post("/sync-now", async (c) => {
  if (!c.env.EASYPOST_API_KEY) {
    return c.json({ error: "EASYPOST_NOT_CONFIGURED" }, 503);
  }
  const db = getDb(c.env.DB);
  const apiKey = c.env.EASYPOST_API_KEY;
  const user = c.get("user");

  let updatedCount = 0;
  let newCount = 0;

  const inFlightShipments = await db
    .selectFrom("shipments")
    .selectAll()
    .where("provider_tracker_id", "is not", null)
    .where("normalized_status", "not in", TERMINAL_SHIPMENT_STATUSES as never[])
    .execute();

  for (const shipment of inFlightShipments) {
    try {
      const tracker = await getTracker(apiKey, shipment.provider_tracker_id!);
      const beforeStatus = shipment.normalized_status;
      const { updated } = await applyTrackerSnapshot(db, shipment, tracker);
      if (updated && normalizeEasyPostStatus(tracker.status) !== beforeStatus) {
        await db.updateTable("shipments").set({ sync_flag: "UPDATED" }).where("id", "=", shipment.id).execute();
        updatedCount++;
      }
    } catch {
      continue; // one bad tracker shouldn't abort the rest of the sync
    }
  }

  const [candidates, knownTrackers] = await Promise.all([
    db.selectFrom("orders").selectAll().where("order_status", "in", ["ON_HOLD", "READY_TO_SHIP", "BATCHED"]).execute(),
    db.selectFrom("shipments").select("provider_tracker_id").where("provider_tracker_id", "is not", null).execute(),
  ]);
  const knownTrackerIds = new Set(knownTrackers.map((r) => r.provider_tracker_id));

  try {
    const { shipments: recentShipments } = await listPurchasedShipments(apiKey, 100);
    for (const epShipment of recentShipments) {
      const tracker = epShipment.tracker;
      if (!tracker || knownTrackerIds.has(tracker.id) || !epShipment.to_address) continue;

      const matchedOrder = matchOrderForRecipient(candidates, epShipment.to_address);
      if (!matchedOrder) continue;

      const linked = await linkOrderToTracker(
        db,
        matchedOrder,
        tracker,
        { eventId: null, eventType: "manual_sync", eventTime: new Date().toISOString() },
        { userId: user.id, reason: "Found via manual 'Sync now' — matched by recipient name + delivery address." },
      );
      if (linked) {
        knownTrackerIds.add(tracker.id);
        if (linked.wasNew) newCount++;
        else updatedCount++;
      }
    }
  } catch (err) {
    const message = err instanceof EasyPostError ? JSON.stringify(err.body) : "Could not reach EasyPost.";
    return c.json({ ok: true, newCount, updatedCount, listError: message });
  }

  return c.json({ ok: true, newCount, updatedCount });
});
