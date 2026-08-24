import { Hono } from "hono";
import type { Kysely } from "kysely";
import { getDb } from "../db/client";
import { validateEasyPostWebhook, type EasyPostWebhookEvent } from "../lib/easypostWebhook";
import { applyTrackerSnapshot } from "../lib/shipmentSync";
import { getShipment, type EasyPostTracker } from "../lib/easypost";
import { matchOrderForRecipient, linkOrderToTracker, getAllUnlinkedCandidates } from "../lib/shipmentAutoLink";
import type { Database } from "../db/types";
import type { AppEnv } from "../middleware/auth";

export const webhooksEasypostRoutes = new Hono<AppEnv>();

/**
 * A tracker.* event for a tracker we don't recognize (provider_tracker_id
 * doesn't match any shipments row) — before this, that meant "created
 * outside this app" and was simply ignored. Real-world cause found: labels
 * bought directly from EasyPost's own web panel never go through this
 * app's own POST /orders/:id/shipments, so no shipments row ever gets
 * registered for them. Bare Trackers carry no recipient name/address of
 * their own (confirmed against EasyPost's docs — only tracking_code,
 * carrier, status, and city/state-level origin/destination locations), but
 * when the label was purchased (not just registered) it has a shipment_id
 * pointing to a full Shipment object, which does have a real to_address.
 * Fetching that and matching it against our own unlinked orders (both
 * pre-shipment For Shipping ones and blank-shipped manual placeholders,
 * see getAllUnlinkedCandidates) by last name + normalized address
 * (matchOrderForRecipient) lets a label created entirely outside this app
 * still land in Shipped with its tracking number filled in, with no
 * polling delay.
 */
async function tryAutoLinkUnmatchedTracker(
  db: Kysely<Database>,
  easypostApiKey: string | undefined,
  tracker: EasyPostTracker,
  event: EasyPostWebhookEvent,
): Promise<string | null> {
  if (!tracker.shipment_id || !easypostApiKey) return null;

  let epShipment;
  try {
    epShipment = await getShipment(easypostApiKey, tracker.shipment_id);
  } catch {
    return null; // can't confirm a recipient without the shipment — never guess
  }
  if (!epShipment.to_address) return null;

  // Real-time counterpart to the same bug fixed on the manual sync
  // endpoints: a blank-shipped order (a manual "mark as shipped"
  // placeholder waiting for its real label) is just as valid a webhook
  // auto-link target as a pre-shipment one, so both groups are searched.
  const candidates = await getAllUnlinkedCandidates(db);

  const matchedOrder = matchOrderForRecipient(candidates, epShipment.to_address);
  if (!matchedOrder) return null;

  const linked = await linkOrderToTracker(
    db,
    matchedOrder,
    tracker,
    { eventId: event.id, eventType: event.description, eventTime: event.created_at, previousAttributes: event.previous_attributes },
    { userId: null, reason: "Matched by recipient name + delivery address from an EasyPost label created outside this app." },
  );

  return linked ? matchedOrder.id : null;
}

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
    const autoLinkedOrderId = await tryAutoLinkUnmatchedTracker(db, c.env.EASYPOST_API_KEY, tracker, event);
    if (!autoLinkedOrderId) {
      // A tracker we don't know about and couldn't confidently match —
      // acknowledge so EasyPost stops retrying, nothing else to act on.
      return c.json({ ok: true, unmatched: tracker.id });
    }
    return c.json({ ok: true, autoLinkedOrderId });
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
