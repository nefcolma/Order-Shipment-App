import { Hono } from "hono";
import type { Kysely } from "kysely";
import { getDb } from "../db/client";
import { recordAudit } from "../lib/audit";
import { getTracker, createTracker, listTrackersByCode, EasyPostError, type EasyPostTracker } from "../lib/easypost";
import { pickOriginalTracker } from "../lib/historyRecovery";
import { applyTrackerSnapshot, propagateStatusToOrder } from "../lib/shipmentSync";
import { normalizeEasyPostStatus } from "../lib/shipmentStatus";
import { findCombinedSiblingShipments } from "../lib/combinedSiblings";
import { findActiveInvoiceForShipment, describeInvoice } from "../lib/billingGuards";
import { requireAuth, type AppEnv } from "../middleware/auth";
import { runAtomicBatch } from "../db/batch";
import type { Database, Order, Shipment } from "../db/types";

// Mounted at /api/v1/shipments — see orders.ts for shipment *creation*
// (POST /api/v1/orders/:orderId/shipments), which lives there so this
// router's blanket requireAuth doesn't need to reach outside its own prefix
// (that mistake previously caused the public EasyPost webhook route, mounted
// as a sibling, to get swept into auth-gating too).
export const shipmentsRoutes = new Hono<AppEnv>();
shipmentsRoutes.use("*", requireAuth);

shipmentsRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  const status = c.req.query("status");
  let query = db.selectFrom("shipments").selectAll();
  if (status) query = query.where("normalized_status", "=", status as never);
  const shipments = await query.orderBy("updated_at", "desc").limit(200).execute();
  return c.json(shipments);
});

shipmentsRoutes.get("/:shipmentId", async (c) => {
  const db = getDb(c.env.DB);
  const shipmentId = c.req.param("shipmentId");
  if (!shipmentId) return c.json({ error: "INVALID_INPUT" }, 400);

  const shipment = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirst();
  if (!shipment) return c.json({ error: "NOT_FOUND" }, 404);

  const events = await db
    .selectFrom("shipment_events")
    .selectAll()
    .where("shipment_id", "=", shipmentId)
    .orderBy("event_time", "desc")
    .execute();

  return c.json({ ...shipment, events });
});

shipmentsRoutes.post("/:shipmentId/acknowledge-address-change", async (c) => {
  const db = getDb(c.env.DB);
  const shipmentId = c.req.param("shipmentId");
  if (!shipmentId) return c.json({ error: "INVALID_INPUT" }, 400);

  const shipment = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirst();
  if (!shipment) return c.json({ error: "NOT_FOUND" }, 404);
  if (!shipment.address_change_required) {
    return c.json({ error: "NOTHING_TO_ACKNOWLEDGE" }, 409);
  }

  const body = await c.req.json().catch(() => null);
  const notes = typeof body?.notes === "string" ? body.notes.trim() : "";
  if (!notes) return c.json({ error: "INVALID_INPUT", message: "notes describing the resolution are required." }, 400);

  const user = c.get("user");
  const nowIso = new Date().toISOString();

  await db
    .updateTable("shipments")
    .set({ address_change_acknowledged_at: nowIso, address_change_acknowledged_by: user.id, updated_at: nowIso })
    .where("id", "=", shipmentId)
    .execute();

  await recordAudit(db, {
    userId: user.id,
    action: "ADDRESS_CHANGE_ACKNOWLEDGED",
    entityType: "SHIPMENT",
    entityId: shipmentId,
    reason: notes,
    correlationId: c.get("correlationId"),
  });

  const updated = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirstOrThrow();
  return c.json(updated);
});

// Manual retry (spec §16.2: "allow an administrator to retry manually").
shipmentsRoutes.post("/:shipmentId/resync", async (c) => {
  if (!c.env.EASYPOST_API_KEY) {
    return c.json({ error: "EASYPOST_NOT_CONFIGURED" }, 503);
  }

  const db = getDb(c.env.DB);
  const shipmentId = c.req.param("shipmentId");
  if (!shipmentId) return c.json({ error: "INVALID_INPUT" }, 400);

  const shipment = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirst();
  if (!shipment) return c.json({ error: "NOT_FOUND" }, 404);
  if (!shipment.provider_tracker_id) {
    return c.json({ error: "NO_TRACKER", message: "This shipment has no EasyPost tracker to sync." }, 409);
  }

  try {
    const tracker = await getTracker(c.env.EASYPOST_API_KEY, shipment.provider_tracker_id);
    await applyTrackerSnapshot(db, shipment, tracker);
  } catch (err) {
    const message = err instanceof EasyPostError ? JSON.stringify(err.body) : "Could not reach EasyPost.";
    return c.json({ error: "EASYPOST_REQUEST_FAILED", message }, 502);
  }

  await recordAudit(db, {
    userId: c.get("user").id,
    action: "SHIPMENT_MANUAL_RESYNC",
    entityType: "SHIPMENT",
    entityId: shipmentId,
    correlationId: c.get("correlationId"),
  });

  const updated = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirstOrThrow();
  return c.json(updated);
});

// Clears a "Sync now" badge (sync_flag) once staff has seen it — persistent
// until dismissed, per explicit user instruction (not a toast that
// disappears on its own), so this is the only way it ever goes away.
shipmentsRoutes.post("/:shipmentId/dismiss-sync-flag", async (c) => {
  const db = getDb(c.env.DB);
  const shipmentId = c.req.param("shipmentId");
  if (!shipmentId) return c.json({ error: "INVALID_INPUT" }, 400);

  const shipment = await db.selectFrom("shipments").select("id").where("id", "=", shipmentId).executeTakeFirst();
  if (!shipment) return c.json({ error: "NOT_FOUND" }, 404);

  await db.updateTable("shipments").set({ sync_flag: null }).where("id", "=", shipmentId).execute();
  return c.json({ ok: true });
});

/**
 * Saves a tracking number + optional carrier onto one shipment and, only if
 * EasyPost is configured, tries to register/re-register a real tracker for
 * it so the order (re)starts receiving live status updates — the exact
 * same sequence whether this is the first number ever saved or a
 * correction to an existing one. A rejected/unreachable EasyPost call
 * never fails the caller: the DB save already succeeded, so this only
 * returns a soft `easypostRegistered: false`. Always records its own audit
 * entry, tagged with whichever `auditAction`/`auditReason` the caller
 * supplies so a combined-shipment propagation (see below) is
 * distinguishable in the log from a direct edit.
 *
 * Exported 2026-09-08 so the manual "Add Order" endpoint
 * (worker/routes/orders.ts) can reuse it for a brand-new order created
 * with a tracking number already known — same graceful-on-EasyPost-
 * failure behavior, not the stricter POST /:orderId/shipments pattern
 * which hard-fails the whole request if EasyPost is briefly down.
 */
export async function applyTrackingNumberToShipment(
  db: Kysely<Database>,
  apiKey: string | undefined,
  shipmentId: string,
  trackingNumber: string,
  carrier: string,
  userId: string,
  correlationId: string,
  auditAction: string,
  auditReason?: string,
): Promise<{ easypostRegistered: boolean; easypostError: string | null }> {
  // A person typing a number decides it belongs to this order — that lifts an earlier "Clear & Revert" block on the
  // same number (migration 0027), so automatic syncing treats it like any other label again.
  const target = await db.selectFrom("shipments").select("order_id").where("id", "=", shipmentId).executeTakeFirst();
  if (target) {
    await db
      .deleteFrom("shipment_link_exclusions")
      .where("order_id", "=", target.order_id)
      .where("tracking_number", "=", trackingNumber)
      .execute();
  }

  await db
    .updateTable("shipments")
    .set({ tracking_number: trackingNumber, carrier: carrier || null, updated_at: new Date().toISOString() })
    .where("id", "=", shipmentId)
    .execute();

  let easypostRegistered = false;
  let easypostError: string | null = null;

  if (apiKey) {
    try {
      // A label bought through EasyPost already has a tracker with its whole history.
      // Creating another one for the same number (what typing it on an order used to
      // do) gives an empty tracker for an old shipment AND a $0.02 TrackerFee, so
      // reuse the existing one when it has data (2026-10-21). Any failure of this
      // lookup just falls back to creating a tracker as before.
      let existing: EasyPostTracker | null = null;
      try {
        existing = pickOriginalTracker((await listTrackersByCode(apiKey, trackingNumber)).trackers, null);
      } catch {
        existing = null;
      }
      const tracker = existing ?? (await createTracker(apiKey, trackingNumber, carrier || undefined));
      await db
        .updateTable("shipments")
        .set({
          provider: "EASYPOST",
          provider_tracker_id: tracker.id,
          carrier: tracker.carrier,
          ...(existing?.shipment_id ? { provider_shipment_id: existing.shipment_id } : {}),
        })
        .where("id", "=", shipmentId)
        .execute();
      const reloaded = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirstOrThrow();
      await applyTrackerSnapshot(db, reloaded, tracker);
      // If the shipment already had this status the snapshot changes nothing, so make sure the order follows it.
      await propagateStatusToOrder(db, reloaded.order_id, normalizeEasyPostStatus(tracker.status), new Date().toISOString());
      easypostRegistered = true;
    } catch (err) {
      easypostError = err instanceof EasyPostError ? JSON.stringify(err.body) : "Could not reach EasyPost.";
    }
  }

  await recordAudit(db, {
    userId,
    action: auditAction,
    entityType: "SHIPMENT",
    entityId: shipmentId,
    reason: auditReason,
    newValues: { trackingNumber, carrier: carrier || null, easypostRegistered },
    correlationId,
  });

  return { easypostRegistered, easypostError };
}


/**
 * Sets (or corrects) a shipment's tracking number — no longer add-only per
 * explicit user instruction, so this now also allows overwriting an
 * existing value (audited as EDITED instead of ADDED_MANUALLY so the two
 * are distinguishable in the log). When the underlying order is part of a
 * Combined shipment, the same tracking number/carrier is automatically
 * propagated to every sibling order's own shipment too — a combined
 * shipment is one physical package, so it cannot correctly have more than
 * one real tracking number.
 */
shipmentsRoutes.patch("/:shipmentId/tracking-number", async (c) => {
  const db = getDb(c.env.DB);
  const shipmentId = c.req.param("shipmentId");
  if (!shipmentId) return c.json({ error: "INVALID_INPUT" }, 400);

  const shipment = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirst();
  if (!shipment) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const trackingNumber = typeof body?.tracking_number === "string" ? body.tracking_number.trim() : "";
  const carrier = typeof body?.carrier === "string" ? body.carrier.trim() : "";

  // Clearing the tracking number to blank undoes the shipment entirely —
  // "al eliminar el Tracking Number... regresa el pedido para For
  // Shipping" — rather than just blanking the field on a shipments row
  // that would then float around meaning "shipped, but no label," which
  // isn't a real state anything else in this app expects. Deletes the
  // shipment (and its shipment_events — same FK-order lesson as the
  // permanent-delete cascade above) and resets order_status to
  // READY_TO_SHIP, the same status "mark as shipped" always transitions
  // *from*, regardless of whatever normalized_status a real EasyPost
  // tracker had progressed the shipment to before this. Deliberately
  // scoped to just this one shipment/order — a Combined sibling's own
  // shipment is left untouched, since undoing one mistaken entry
  // shouldn't silently undo a sibling's real shipment too.
  if (!trackingNumber) {
    // The restricted Billing profile may edit a tracking number but never
    // un-ship an order (owner's rule: no deleting) — this branch deletes the
    // shipment and sends the order back to For Shipping.
    if (c.get("user").access_profile === "BILLING") {
      return c.json(
        { error: "FORBIDDEN", message: "Your account can edit a tracking number but can't clear it (that removes the shipment)." },
        403,
      );
    }
    // A shipment that is on a billing invoice can't be removed from under it.
    const billed = await findActiveInvoiceForShipment(db, shipmentId);
    if (billed) {
      return c.json(
        { error: "SHIPMENT_BILLED", message: `This shipment is on ${describeInvoice(billed)}. Void or discard that invoice first.` },
        409,
      );
    }
    const eventCount = (
      await db.selectFrom("shipment_events").select(({ fn }) => fn.countAll<number>().as("count")).where("shipment_id", "=", shipmentId).executeTakeFirstOrThrow()
    ).count;

    // Remember that this label was taken off this order, or the EasyPost label search / webhook finds the same
    // label again (it still exists, addressed to this customer) and moves the order back to Shipped within minutes —
    // what happened to 8301000157722 twice on 2026-11-17. Typing the number again by hand lifts the block.
    const excludeLabel = shipment.provider_tracker_id || shipment.tracking_number;
    await runAtomicBatch(c.env.DB, [
      db.deleteFrom("shipment_events").where("shipment_id", "=", shipmentId).compile(),
      db.deleteFrom("shipments").where("id", "=", shipmentId).compile(),
      db.updateTable("orders").set({ order_status: "READY_TO_SHIP", updated_at: new Date().toISOString() }).where("id", "=", shipment.order_id).compile(),
      ...(excludeLabel
        ? [
            db
              .insertInto("shipment_link_exclusions")
              .values({
                id: crypto.randomUUID(),
                order_id: shipment.order_id,
                provider_tracker_id: shipment.provider_tracker_id,
                tracking_number: shipment.tracking_number,
                created_by: c.get("user").id,
              })
              .compile(),
          ]
        : []),
    ]);

    await recordAudit(db, {
      userId: c.get("user").id,
      action: "SHIPMENT_TRACKING_NUMBER_CLEARED_REVERTED_TO_FOR_SHIPPING",
      entityType: "SHIPMENT",
      entityId: shipmentId,
      previousValues: { shipment, shipmentEventCount: eventCount },
      newValues: { order_status: "READY_TO_SHIP" },
      correlationId: c.get("correlationId"),
    });

    return c.json({ reverted: true, orderId: shipment.order_id });
  }

  const isEdit = Boolean(shipment.tracking_number);
  const user = c.get("user");
  const correlationId = c.get("correlationId");
  const apiKey = c.env.EASYPOST_API_KEY;

  const { easypostRegistered, easypostError } = await applyTrackingNumberToShipment(
    db,
    apiKey,
    shipmentId,
    trackingNumber,
    carrier,
    user.id,
    correlationId,
    isEdit ? "SHIPMENT_TRACKING_NUMBER_EDITED" : "SHIPMENT_TRACKING_NUMBER_ADDED_MANUALLY",
    isEdit ? `Previous value: ${shipment.tracking_number}` : undefined,
  );

  let syncedCombinedCount = 0;
  const order = await db.selectFrom("orders").selectAll().where("id", "=", shipment.order_id).executeTakeFirst();
  if (order) {
    const siblingShipments = await findCombinedSiblingShipments(db, order, shipment);
    for (const sibling of siblingShipments) {
      if (sibling.tracking_number === trackingNumber) continue; // already correct
      await applyTrackingNumberToShipment(
        db,
        apiKey,
        sibling.id,
        trackingNumber,
        carrier,
        user.id,
        correlationId,
        "SHIPMENT_TRACKING_NUMBER_SYNCED_FROM_COMBINED_ORDER",
        `Matched to combined order ${order.contract_number}'s tracking number`,
      );
      syncedCombinedCount++;
    }
  }

  const updated = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirstOrThrow();
  return c.json({ ...updated, easypostRegistered, easypostError, syncedCombinedCount });
});
