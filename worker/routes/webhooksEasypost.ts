import { Hono } from "hono";
import { getDb } from "../db/client";
import { validateEasyPostWebhook } from "../lib/easypostWebhook";
import { applyTrackerSnapshot } from "../lib/shipmentSync";
import type { EasyPostTracker } from "../lib/easypost";
import type { AppEnv } from "../middleware/auth";

export const webhooksEasypostRoutes = new Hono<AppEnv>();

// No requireAuth: EasyPost calls this directly and can't carry our session
// cookie. Authenticity comes entirely from the HMAC signature instead.
webhooksEasypostRoutes.post("/", async (c) => {
  if (!c.env.EASYPOST_WEBHOOK_SECRET) {
    // Fail closed: never accept unverifiable events.
    return c.json({ error: "WEBHOOK_NOT_CONFIGURED" }, 503);
  }

  const rawBody = await c.req.text();
  const signature = c.req.header("X-Hmac-Signature") ?? c.req.header("x-hmac-signature") ?? null;

  const result = await validateEasyPostWebhook(rawBody, signature, c.env.EASYPOST_WEBHOOK_SECRET);
  if (!result.valid) {
    return c.json({ error: "INVALID_SIGNATURE" }, 401);
  }

  const { event } = result;
  const db = getDb(c.env.DB);

  // Dedupe by EasyPost's own event id (spec §5.2/§16.5).
  const existing = await db
    .selectFrom("shipment_events")
    .select("id")
    .where("provider_event_id", "=", event.id)
    .executeTakeFirst();
  if (existing) {
    return c.json({ ok: true, deduped: true });
  }

  if (!event.description.startsWith("tracker.")) {
    // We only act on tracker events in v1; acknowledge anything else so
    // EasyPost doesn't retry it.
    return c.json({ ok: true, ignored: event.description });
  }

  const tracker = event.result as unknown as EasyPostTracker;
  const shipment = await db
    .selectFrom("shipments")
    .selectAll()
    .where("provider_tracker_id", "=", tracker.id)
    .executeTakeFirst();

  if (!shipment) {
    // A tracker we don't know about (e.g. created outside this app) — store
    // nothing to act on, just acknowledge so EasyPost stops retrying.
    return c.json({ ok: true, unmatched: tracker.id });
  }

  // Record the envelope event id even though applyTrackerSnapshot records
  // its own per-tracking-detail rows, so the dedup check above works next
  // time this exact event is redelivered.
  await db
    .insertInto("shipment_events")
    .values({
      id: crypto.randomUUID(),
      shipment_id: shipment.id,
      provider_event_id: event.id,
      event_type: event.description,
      provider_status: tracker.status,
      normalized_status: null,
      event_time: event.created_at,
      raw_payload: JSON.stringify({ description: event.description, previous_attributes: event.previous_attributes }),
    })
    .execute();

  await applyTrackerSnapshot(db, shipment, tracker);

  return c.json({ ok: true });
});
