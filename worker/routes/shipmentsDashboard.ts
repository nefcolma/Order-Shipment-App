import { Hono } from "hono";
import { getDb } from "../db/client";
import { requireAuth, type AppEnv } from "../middleware/auth";

export const shipmentsDashboardRoutes = new Hono<AppEnv>();
shipmentsDashboardRoutes.use("*", requireAuth);

const LIST_LIMIT = 500;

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

// Not yet given a label — READY_TO_SHIP or already reserved into a batch
// (BATCHED) but no `shipments` row exists yet. Excludes ON_HOLD: those
// aren't actionable yet and already have a home on the Orders page.
shipmentsDashboardRoutes.get("/for-shipping", async (c) => {
  const db = getDb(c.env.DB);
  const orders = await db
    .selectFrom("orders")
    .selectAll()
    .where("order_status", "in", ["READY_TO_SHIP", "BATCHED"])
    .orderBy("eligible_ship_at", "asc")
    .limit(LIST_LIMIT)
    .execute();
  return c.json(orders);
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
      "orders.shipping_recipient_name",
      "orders.category",
      "orders.sale_date",
      "shipments.label_created_at",
      "shipments.carrier",
      "shipments.tracking_number",
      "shipments.normalized_status",
    ])
    .orderBy("shipments.label_created_at", "desc")
    .limit(LIST_LIMIT)
    .execute();

  // "Legacy_" name prefix matches the same convention already used on the
  // real bulk shipping report (worker/lib/bulkShippingReport.ts) — not
  // derivable from a shared column, so applied the same way here.
  return c.json(
    rows.map((r) => ({
      ...r,
      billToName: r.category === "LEGACY" ? `Legacy_${r.shipping_recipient_name}` : r.shipping_recipient_name,
    })),
  );
});

shipmentsDashboardRoutes.get("/tracking", async (c) => {
  const db = getDb(c.env.DB);
  const rows = await db
    .selectFrom("shipments")
    .innerJoin("orders", "orders.id", "shipments.order_id")
    .select([
      "orders.contract_number",
      "orders.shipping_recipient_name",
      "shipments.carrier",
      "shipments.tracking_number",
      "shipments.normalized_status",
      "shipments.provider_status",
      "shipments.last_synced_at",
    ])
    .orderBy("shipments.last_synced_at", "desc")
    .limit(LIST_LIMIT)
    .execute();
  return c.json(rows);
});

shipmentsDashboardRoutes.get("/removed-cancelled", async (c) => {
  const db = getDb(c.env.DB);
  const orders = await db
    .selectFrom("orders")
    .selectAll()
    .where("order_status", "=", "CANCELED")
    .orderBy("updated_at", "desc")
    .limit(LIST_LIMIT)
    .execute();
  return c.json(orders);
});
