import { Hono } from "hono";
import { getDb } from "../db/client";
import { recordAudit } from "../lib/audit";
import { calculateReleaseDate, nextBusinessDay, previousBusinessDay } from "../lib/holdEngine";
import { zonedMidnightToUtc, currentCentralDateKey, CENTRAL_TZ } from "../lib/centralTime";
import { createTracker, EasyPostError } from "../lib/easypost";
import { normalizeEasyPostStatus } from "../lib/shipmentStatus";
import { applyTrackerSnapshot } from "../lib/shipmentSync";
import { requireAuth, requireRole, type AppEnv } from "../middleware/auth";
import { runAtomicBatch } from "../db/batch";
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

// Manual status toggle for the For Shipping tab's status dropdown
// (Hold ⇄ Awaiting Shipment) — open to any authenticated staff, not
// ADMIN-gated like hold-override above (confirmed with the user: For
// Shipping is an everyday operations page). Deliberately a separate,
// more permissive path from hold-override: that endpoint only nudges the
// calculated release date by ±1 business day, whereas this one is a full
// manual override in either direction, always reasoned and audited.
// hold_override_days is cleared (not carried over) since it specifically
// means "day delta from the nominal date," which no longer applies once a
// full manual override has been made.
ordersRoutes.patch("/:orderId/status", async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);
  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const targetStatus = body?.status;
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if ((targetStatus !== "ON_HOLD" && targetStatus !== "READY_TO_SHIP") || !reason) {
    return c.json({ error: "INVALID_INPUT", message: "status ('ON_HOLD' or 'READY_TO_SHIP') and reason are required." }, 400);
  }

  const user = c.get("user");
  const nowIso = new Date().toISOString();
  const previousValues = { order_status: order.order_status, eligible_ship_at: order.eligible_ship_at };

  if (targetStatus === "READY_TO_SHIP") {
    if (order.order_status !== "ON_HOLD") {
      return c.json({ error: "INVALID_STATE", message: "Only an order currently on Hold can be released this way." }, 409);
    }
    await db
      .updateTable("orders")
      .set({
        order_status: "READY_TO_SHIP",
        eligible_ship_at: nowIso,
        hold_override_days: null,
        hold_override_reason: reason,
        hold_override_by: user.id,
        hold_override_at: nowIso,
        updated_at: nowIso,
      })
      .where("id", "=", orderId)
      .execute();
  } else {
    if (order.order_status !== "READY_TO_SHIP") {
      return c.json(
        {
          error: "INVALID_STATE",
          message:
            order.order_status === "BATCHED"
              ? "This order is already reserved in a shipping batch — void the batch first to change its status."
              : "Only an order currently Awaiting Shipment can be put back on Hold.",
        },
        409,
      );
    }
    const releaseDate = typeof body?.release_date === "string" ? body.release_date : "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(releaseDate)) {
      return c.json({ error: "INVALID_INPUT", message: "release_date (YYYY-MM-DD) is required when re-applying Hold." }, 400);
    }
    if (releaseDate < currentCentralDateKey()) {
      return c.json({ error: "INVALID_INPUT", message: "release_date can't be in the past." }, 422);
    }
    await db
      .updateTable("orders")
      .set({
        order_status: "ON_HOLD",
        eligible_ship_at: zonedMidnightToUtc(releaseDate, CENTRAL_TZ).toISOString(),
        hold_override_days: null,
        hold_override_reason: reason,
        hold_override_by: user.id,
        hold_override_at: nowIso,
        updated_at: nowIso,
      })
      .where("id", "=", orderId)
      .execute();
  }

  await recordAudit(db, {
    userId: user.id,
    action: "ORDER_STATUS_MANUALLY_CHANGED",
    entityType: "ORDER",
    entityId: orderId,
    previousValues,
    newValues: { status: targetStatus },
    reason,
    correlationId: c.get("correlationId"),
  });

  const updatedOrder = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirstOrThrow();
  return c.json(updatedOrder);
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

/**
 * Deletes a single order, permanently. Blocked (409) if it already has a
 * real shipment/label — same "before a label is created" line the customer
 * portal's own cancel-shipment rule uses (CLAUDE.md); once a label exists
 * the order has real-world fulfillment history that shouldn't be erasable.
 */
ordersRoutes.delete("/:orderId", requireRole("ADMIN"), async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);

  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const hasShipment = await db.selectFrom("shipments").select("id").where("order_id", "=", orderId).executeTakeFirst();
  if (hasShipment) {
    return c.json(
      {
        error: "ORDER_ALREADY_SHIPPED",
        message: "Cannot delete: this order already has a shipping label/tracking record.",
      },
      409,
    );
  }

  const affectedBatches = await db
    .selectFrom("shipping_batch_orders")
    .select("shipping_batch_id")
    .where("order_id", "=", orderId)
    .execute();

  const deleteQueries = [
    db.deleteFrom("shipping_batch_orders").where("order_id", "=", orderId).compile(),
    db.updateTable("import_issues").set({ existing_order_id: null }).where("existing_order_id", "=", orderId).compile(),
    db.deleteFrom("orders").where("id", "=", orderId).compile(),
  ];

  try {
    await runAtomicBatch(c.env.DB, deleteQueries);
  } catch (err) {
    return c.json(
      { error: "DELETE_FAILED", message: err instanceof Error ? err.message : "Could not delete this order." },
      500,
    );
  }

  for (const { shipping_batch_id } of affectedBatches) {
    const { count } = await db
      .selectFrom("shipping_batch_orders")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .where("shipping_batch_id", "=", shipping_batch_id)
      .executeTakeFirstOrThrow();
    await db.updateTable("shipping_batches").set({ order_count: count }).where("id", "=", shipping_batch_id).execute();
  }

  const user = c.get("user");
  await recordAudit(db, {
    userId: user.id,
    action: "ORDER_DELETED",
    entityType: "ORDER",
    entityId: orderId,
    previousValues: order,
    correlationId: c.get("correlationId"),
  });

  return c.json({ deleted: true });
});

/**
 * Bulk "mark as shipped" for orders whose label was purchased through some
 * channel other than this app's own POST /:orderId/shipments — e.g. a real
 * bulk EasyPost label purchase using the reports this app generates, which
 * never calls back to this app's webhook because it wasn't created via our
 * own association flow (see the EasyPost investigation notes in CLAUDE.md).
 * Creates a shipment row with no tracking number yet (added later via
 * PATCH /api/v1/shipments/:id/tracking-number) rather than blocking on one.
 */
ordersRoutes.post("/mark-shipped", async (c) => {
  const db = getDb(c.env.DB);
  const body = await c.req.json().catch(() => null);
  const orderIds = Array.isArray(body?.orderIds) ? body.orderIds.filter((id: unknown) => typeof id === "string") : [];
  if (orderIds.length === 0) return c.json({ error: "INVALID_INPUT", message: "orderIds is required." }, 400);

  const user = c.get("user");
  const nowIso = new Date().toISOString();
  const skippedOrderIds: string[] = [];
  let markedCount = 0;

  for (const orderId of orderIds) {
    const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
    if (!order) {
      skippedOrderIds.push(orderId);
      continue;
    }

    const existingShipment = await db.selectFrom("shipments").select("id").where("order_id", "=", orderId).executeTakeFirst();
    if (existingShipment) {
      skippedOrderIds.push(orderId);
      continue;
    }

    const shipmentId = crypto.randomUUID();
    await db
      .insertInto("shipments")
      .values({
        id: shipmentId,
        order_id: orderId,
        shipping_batch_id: order.active_shipping_batch_id,
        provider: "MANUAL",
        tracking_number: null,
        carrier: null,
        normalized_status: "UNKNOWN",
        label_created_at: nowIso,
      })
      .execute();

    if (order.order_status === "BATCHED" || order.order_status === "READY_TO_SHIP") {
      await db.updateTable("orders").set({ order_status: "LABEL_CREATED", updated_at: nowIso }).where("id", "=", orderId).execute();
    }

    await recordAudit(db, {
      userId: user.id,
      action: "ORDER_MARKED_SHIPPED_MANUALLY",
      entityType: "ORDER",
      entityId: orderId,
      newValues: { shipmentId },
      correlationId: c.get("correlationId"),
    });

    markedCount += 1;
  }

  return c.json({ markedCount, skippedOrderIds });
});

/** Free-text notes column ("Remarks" in the Shipments Dashboard) — stored on the order, editable by any staff user. */
ordersRoutes.patch("/:orderId/remarks", async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);

  const order = await db.selectFrom("orders").select("id").where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const remarks = typeof body?.special_comments === "string" ? body.special_comments.trim() : "";

  await db
    .updateTable("orders")
    .set({ special_comments: remarks || null, updated_at: new Date().toISOString() })
    .where("id", "=", orderId)
    .execute();

  await recordAudit(db, {
    userId: c.get("user").id,
    action: "ORDER_REMARKS_UPDATED",
    entityType: "ORDER",
    entityId: orderId,
    newValues: { special_comments: remarks || null },
    correlationId: c.get("correlationId"),
  });

  return c.json({ ok: true, special_comments: remarks || null });
});

// Manual Yes/No invoice-sent marker for the Shipped tab's Invoice column
// (replaces the honest "—" placeholder shown while there's no real
// billing/invoice system — Milestone 7 isn't built). Same pattern as
// remarks above: any authenticated staff, simple set-and-audit.
ordersRoutes.patch("/:orderId/invoice", async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);

  const order = await db.selectFrom("orders").select("id").where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const invoiceSent = body?.invoice_sent;
  if (invoiceSent !== "YES" && invoiceSent !== "NO" && invoiceSent !== null) {
    return c.json({ error: "INVALID_INPUT", message: "invoice_sent must be 'YES', 'NO', or null." }, 400);
  }

  await db
    .updateTable("orders")
    .set({ invoice_sent: invoiceSent, updated_at: new Date().toISOString() })
    .where("id", "=", orderId)
    .execute();

  await recordAudit(db, {
    userId: c.get("user").id,
    action: "ORDER_INVOICE_STATUS_UPDATED",
    entityType: "ORDER",
    entityId: orderId,
    newValues: { invoice_sent: invoiceSent },
    correlationId: c.get("correlationId"),
  });

  return c.json({ ok: true, invoice_sent: invoiceSent });
});
