import { Hono } from "hono";
import { getDb } from "../db/client";
import { recordAudit } from "../lib/audit";
import { getTracker, createTracker, EasyPostError } from "../lib/easypost";
import { applyTrackerSnapshot } from "../lib/shipmentSync";
import { requireAuth, type AppEnv } from "../middleware/auth";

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
 * Fills in a tracking number for a shipment that doesn't have one yet
 * (e.g. one created via the bulk "mark as shipped" flow in
 * worker/routes/orders.ts). Always saves the number first, then — only if
 * EasyPost is configured — tries to register a real tracker for it so this
 * order starts receiving live status updates going forward, exactly like
 * one created the normal way. A rejected/unreachable EasyPost call doesn't
 * fail the request: the number is already saved, so this only returns a
 * soft `easypostRegistered: false` instead of an error.
 */
shipmentsRoutes.patch("/:shipmentId/tracking-number", async (c) => {
  const db = getDb(c.env.DB);
  const shipmentId = c.req.param("shipmentId");
  if (!shipmentId) return c.json({ error: "INVALID_INPUT" }, 400);

  const shipment = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirst();
  if (!shipment) return c.json({ error: "NOT_FOUND" }, 404);
  if (shipment.tracking_number) {
    return c.json({ error: "ALREADY_HAS_TRACKING_NUMBER", message: "This shipment already has a tracking number." }, 409);
  }

  const body = await c.req.json().catch(() => null);
  const trackingNumber = typeof body?.tracking_number === "string" ? body.tracking_number.trim() : "";
  const carrier = typeof body?.carrier === "string" ? body.carrier.trim() : "";
  if (!trackingNumber) return c.json({ error: "INVALID_INPUT", message: "tracking_number is required." }, 400);

  await db
    .updateTable("shipments")
    .set({ tracking_number: trackingNumber, carrier: carrier || null, updated_at: new Date().toISOString() })
    .where("id", "=", shipmentId)
    .execute();

  const user = c.get("user");
  let easypostRegistered = false;
  let easypostError: string | null = null;

  if (c.env.EASYPOST_API_KEY) {
    try {
      const tracker = await createTracker(c.env.EASYPOST_API_KEY, trackingNumber, carrier || undefined);
      await db
        .updateTable("shipments")
        .set({ provider: "EASYPOST", provider_tracker_id: tracker.id, carrier: tracker.carrier })
        .where("id", "=", shipmentId)
        .execute();
      const reloaded = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirstOrThrow();
      await applyTrackerSnapshot(db, reloaded, tracker);
      easypostRegistered = true;
    } catch (err) {
      easypostError = err instanceof EasyPostError ? JSON.stringify(err.body) : "Could not reach EasyPost.";
    }
  }

  await recordAudit(db, {
    userId: user.id,
    action: "SHIPMENT_TRACKING_NUMBER_ADDED_MANUALLY",
    entityType: "SHIPMENT",
    entityId: shipmentId,
    newValues: { trackingNumber, carrier: carrier || null, easypostRegistered },
    correlationId: c.get("correlationId"),
  });

  const updated = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirstOrThrow();
  return c.json({ ...updated, easypostRegistered, easypostError });
});
