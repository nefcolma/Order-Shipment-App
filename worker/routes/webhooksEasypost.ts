import { Hono } from "hono";
import { isNonSmartLabel } from "../lib/labelSource";
import type { Kysely } from "kysely";
import { getDb } from "../db/client";
import { validateEasyPostWebhook, type EasyPostWebhookEvent } from "../lib/easypostWebhook";
import { applyTrackerSnapshot } from "../lib/shipmentSync";
import { getShipment, type EasyPostTracker } from "../lib/easypost";
import {
  matchOrderForRecipient,
  linkOrderToTracker,
  linkCombinedPartners,
  getUnlinkedCandidatesNear,
  loadBorrowedShipments,
  makeSharedLabelRecipientLookup,
  relinkBorrowedShipmentToOwnLabel,
  OWN_LABEL_MAX_DAYS_APART,
} from "../lib/shipmentAutoLink";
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
  // auto-link target as a pre-shipment one, so both groups are searched —
  // narrowed to the label's own state + ZIP, since a match needs the same
  // address anyway.
  const { state, zip } = epShipment.to_address;
  if (!state || !zip) return null;
  const candidates = await getUnlinkedCandidatesNear(db, state, zip);

  // "Own label wins" (2026-10-26): an order that was handed its Combined
  // partner's tracker is a candidate for a label addressed to itself too.
  const dayMs = 86_400_000;
  const labelTime = Date.parse(tracker.created_at);
  const around = Number.isFinite(labelTime) ? labelTime : Date.now();
  const borrowed = await loadBorrowedShipments(db, {
    fromIso: new Date(around - OWN_LABEL_MAX_DAYS_APART * dayMs).toISOString(),
    toIso: new Date(around + OWN_LABEL_MAX_DAYS_APART * dayMs).toISOString(),
    state,
    zip,
  }).catch((err) => {
    // An add-on to the normal auto-link: never let it break a webhook delivery.
    console.error("own-label lookup failed", err);
    return [] as Awaited<ReturnType<typeof loadBorrowedShipments>>;
  });

  const matchedOrder = matchOrderForRecipient([...candidates, ...borrowed.map((b) => b.order)], epShipment.to_address);
  if (!matchedOrder) return null;
  // A web-store label for a Smart customer at the same house is not theirs — see labelSource.ts.
  if (isNonSmartLabel(epShipment.reference, matchedOrder.contract_number)) {
    console.log(`auto-link skipped: label ${epShipment.id} matched order ${matchedOrder.contract_number} but its reference "${epShipment.reference}" is not a Smart one`);
    return null;
  }

  const borrowedEntry = borrowed.find((b) => b.order.id === matchedOrder.id);
  if (borrowedEntry) {
    const moved = await relinkBorrowedShipmentToOwnLabel(db, borrowedEntry, tracker, makeSharedLabelRecipientLookup(easypostApiKey), {
      userId: null,
      reason: "Matched by recipient name + delivery address from an EasyPost label — this order's own label; it had been given the tracking number of its Combined partner's label.",
    });
    return moved ? matchedOrder.id : null;
  }

  const linked = await linkOrderToTracker(
    db,
    matchedOrder,
    tracker,
    { eventId: event.id, eventType: event.description, eventTime: event.created_at, previousAttributes: event.previous_attributes },
    { userId: null, reason: "Matched by recipient name + delivery address from an EasyPost label created outside this app." },
  );
  if (!linked) return null;

  // One label covers a Combined pair: the partner order gets the same tracker.
  await linkCombinedPartners(db, matchedOrder, linked.shipmentId, tracker, { userId: null });
  return matchedOrder.id;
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
  // More than one shipment can share a tracker: a Combined pair is one package
  // with one tracking number, so both orders' shipments carry the same tracker.
  const shipments = await db.selectFrom("shipments").selectAll().where("provider_tracker_id", "=", tracker.id).execute();
  const shipment = shipments[0];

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

  for (const sharing of shipments) await applyTrackerSnapshot(db, sharing, tracker);

  return c.json({ ok: true });
});
