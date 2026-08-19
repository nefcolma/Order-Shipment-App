import { Hono } from "hono";
import { getDb } from "../db/client";
import { recordAudit } from "../lib/audit";
import { calculateReleaseDate, nextBusinessDay, previousBusinessDay } from "../lib/holdEngine";
import { zonedMidnightToUtc, CENTRAL_TZ } from "../lib/centralTime";
import { createTracker, EasyPostError } from "../lib/easypost";
import { normalizeEasyPostStatus } from "../lib/shipmentStatus";
import { applyTrackerSnapshot } from "../lib/shipmentSync";
import { requireAuth, requireRole, type AppEnv } from "../middleware/auth";
import type { OrderStatus } from "../db/types";

export const ordersRoutes = new Hono<AppEnv>();
ordersRoutes.use("*", requireAuth);

const ORDER_STATUSES: OrderStatus[] = [
  "ON_HOLD",
  "READY_TO_SHIP",
  "BATCHED",
  "LABEL_CREATED",
  "IN_TRANSIT",
  "DELIVERED",
  "HISTORICAL_UNRECONCILED",
  "DELIVERY_EXCEPTION",
  "ADDRESS_CHANGE_REQUIRED",
  "RETURN_TO_SENDER",
  "CANCELED",
];

ordersRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  const q = c.req.query();

  let query = db.selectFrom("orders").selectAll();

  if (q.contract_number) query = query.where("contract_number", "=", q.contract_number.trim());
  if (q.state) query = query.where("state", "=", q.state.trim().toUpperCase());
  if (q.order_status && ORDER_STATUSES.includes(q.order_status as OrderStatus)) {
    query = query.where("order_status", "=", q.order_status as OrderStatus);
  }
  if (q.import_mode === "OPERATIONAL" || q.import_mode === "HISTORICAL_BACKFILL") {
    query = query.where("import_mode", "=", q.import_mode);
  }
  if (q.name) {
    const pattern = `%${q.name.trim()}%`;
    query = query.where((eb) =>
      eb.or([
        eb("purchaser_name", "like", pattern),
        eb("shipping_recipient_name", "like", pattern),
        eb("beneficiary_name", "like", pattern),
      ]),
    );
  }
  if (q.sale_entry_from) query = query.where("sale_entry_date", ">=", q.sale_entry_from);
  if (q.sale_entry_to) query = query.where("sale_entry_date", "<=", q.sale_entry_to);

  const limit = Math.min(Number(q.limit) || 50, 200);
  const offset = Math.max(Number(q.offset) || 0, 0);

  const [rows, totalRow] = await Promise.all([
    query.orderBy("created_at", "desc").limit(limit).offset(offset).execute(),
    query.clearSelect().select(({ fn }) => [fn.countAll<number>().as("count")]).executeTakeFirst(),
  ]);

  return c.json({ orders: rows, total: totalRow?.count ?? 0, limit, offset });
});

ordersRoutes.get("/:orderId", async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);

  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const [auditTrail, shipments, batches] = await Promise.all([
    db
      .selectFrom("audit_log")
      .selectAll()
      .where("entity_type", "=", "ORDER")
      .where("entity_id", "=", orderId)
      .orderBy("timestamp", "asc")
      .execute(),
    db.selectFrom("shipments").selectAll().where("order_id", "=", orderId).execute(),
    db
      .selectFrom("shipping_batch_orders")
      .innerJoin("shipping_batches", "shipping_batches.id", "shipping_batch_orders.shipping_batch_id")
      .select(["shipping_batches.id", "shipping_batches.batch_number", "shipping_batches.business_date", "shipping_batches.status"])
      .where("shipping_batch_orders.order_id", "=", orderId)
      .execute(),
  ]);

  return c.json({ ...order, auditTrail, shipments, batches });
});

ordersRoutes.post("/:orderId/hold-override", requireRole("ADMIN"), async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);
  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  if (order.order_status !== "ON_HOLD") {
    return c.json(
      { error: "INVALID_STATE", message: "Only an order currently ON_HOLD can have its release date overridden." },
      409,
    );
  }

  const body = await c.req.json().catch(() => null);
  const revisedDate = typeof body?.revised_date === "string" ? body.revised_date : "";
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";

  if (!/^\d{4}-\d{2}-\d{2}$/.test(revisedDate) || !reason) {
    return c.json({ error: "INVALID_INPUT", message: "revised_date (YYYY-MM-DD) and reason are required." }, 400);
  }

  const nominalDate = calculateReleaseDate(order.sale_entry_date, order.hold_days_applied);

  // Never negative (spec §3): the revised date can't be earlier than Sale
  // Entry — which for a zero-day-hold state (nominal === sale entry) means
  // no earlier than the nominal date itself.
  if (revisedDate < order.sale_entry_date) {
    return c.json(
      { error: "INVALID_OVERRIDE", message: "The revised date cannot be earlier than the Sale Entry date." },
      422,
    );
  }

  const allowedDates = new Set([previousBusinessDay(nominalDate), nominalDate, nextBusinessDay(nominalDate)]);
  if (!allowedDates.has(revisedDate)) {
    return c.json(
      {
        error: "INVALID_OVERRIDE",
        message: "The revised date must be within 1 business day of the calculated release date.",
      },
      422,
    );
  }

  const user = c.get("user");
  const previousEligibleShipAt = order.eligible_ship_at;
  const newEligibleShipAt = zonedMidnightToUtc(revisedDate, CENTRAL_TZ).toISOString();
  const dayDelta = revisedDate === nominalDate ? 0 : revisedDate > nominalDate ? 1 : -1;
  const nowIso = new Date().toISOString();

  await db
    .updateTable("orders")
    .set({
      eligible_ship_at: newEligibleShipAt,
      hold_override_days: dayDelta,
      hold_override_reason: reason,
      hold_override_by: user.id,
      hold_override_at: nowIso,
      updated_at: nowIso,
    })
    .where("id", "=", orderId)
    .execute();

  await recordAudit(db, {
    userId: user.id,
    action: "HOLD_OVERRIDE_APPLIED",
    entityType: "ORDER",
    entityId: orderId,
    previousValues: { eligible_ship_at: previousEligibleShipAt },
    newValues: { eligible_ship_at: newEligibleShipAt, dayDelta, revisedDate },
    reason,
    correlationId: c.get("correlationId"),
  });

  const updated = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirstOrThrow();
  return c.json(updated);
});

ordersRoutes.post("/:orderId/shipments", async (c) => {
  if (!c.env.EASYPOST_API_KEY) {
    return c.json(
      { error: "EASYPOST_NOT_CONFIGURED", message: "EasyPost isn't configured on this deployment yet." },
      503,
    );
  }

  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);

  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const trackingNumber = typeof body?.tracking_number === "string" ? body.tracking_number.trim() : "";
  const carrier = typeof body?.carrier === "string" ? body.carrier.trim() : "";

  if (!trackingNumber) {
    return c.json({ error: "INVALID_INPUT", message: "tracking_number is required." }, 400);
  }

  const user = c.get("user");
  const nowIso = new Date().toISOString();

  let tracker;
  try {
    tracker = await createTracker(c.env.EASYPOST_API_KEY, trackingNumber, carrier || undefined);
  } catch (err) {
    const message = err instanceof EasyPostError ? JSON.stringify(err.body) : "Could not reach EasyPost.";
    return c.json({ error: "EASYPOST_REQUEST_FAILED", message }, 502);
  }

  const shipmentId = crypto.randomUUID();
  await db
    .insertInto("shipments")
    .values({
      id: shipmentId,
      order_id: orderId,
      shipping_batch_id: order.active_shipping_batch_id,
      provider: "EASYPOST",
      provider_tracker_id: tracker.id,
      carrier: tracker.carrier,
      tracking_number: tracker.tracking_code,
      normalized_status: normalizeEasyPostStatus(tracker.status),
      provider_status: tracker.status,
      label_created_at: nowIso,
      last_synced_at: nowIso,
    })
    .execute();

  const shipment = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirstOrThrow();
  await applyTrackerSnapshot(db, shipment, tracker);

  if (order.order_status === "BATCHED" || order.order_status === "READY_TO_SHIP") {
    await db
      .updateTable("orders")
      .set({ order_status: "LABEL_CREATED", updated_at: nowIso })
      .where("id", "=", orderId)
      .execute();
  }

  await recordAudit(db, {
    userId: user.id,
    action: "SHIPMENT_ASSOCIATED",
    entityType: "ORDER",
    entityId: orderId,
    newValues: { shipmentId, trackingNumber, carrier: tracker.carrier },
    correlationId: c.get("correlationId"),
  });

  const updated = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirstOrThrow();
  return c.json(updated, 201);
});
