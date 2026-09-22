import type { Kysely } from "kysely";
import type { Database, Order } from "../db/types";
import { extractLastName } from "./nameParsing";
import { normalizeAddress } from "./shipmentGrouping";
import { normalizeEasyPostStatus } from "./shipmentStatus";
import { applyTrackerSnapshot } from "./shipmentSync";
import { recordAudit } from "./audit";
import type { EasyPostAddress, EasyPostTracker } from "./easypost";

// EasyPost's to_address.name is a plain "First [Middle] Last" shipping-label
// name with no delimiter marking where the last name starts (unlike the
// CET's "Last, First Middle" convention extractLastName parses), so a
// fixed number of trailing words can't be assumed — a compound surname
// ("Kathy De Peri") needs 2 trailing words, a single one needs 1. Checked
// against each candidate's own (already-known, correctly multi-word-aware)
// last name instead: does the label name end with that exact surname on a
// word boundary. A real bug found via live testing — the original
// single-trailing-token heuristic matched "Mark Giancola" fine but missed
// "Kathy De Peri" entirely (extracted "Peri", not "De Peri").
function nameEndsWithSurname(fullName: string, surname: string): boolean {
  const normalizedFull = fullName.trim().toUpperCase();
  const normalizedSurname = surname.trim().toUpperCase();
  if (!normalizedSurname) return false;
  return normalizedFull === normalizedSurname || normalizedFull.endsWith(` ${normalizedSurname}`);
}

type MatchableOrder = Pick<
  Order,
  "shipping_recipient_source" | "beneficiary_last_name" | "purchaser_name" | "shipping_recipient_name" | "primary_street_address" | "city" | "state" | "zip"
>;

/**
 * Finds the one candidate order matching an EasyPost shipment's recipient,
 * for auto-linking a label created outside this app (e.g. purchased
 * directly from EasyPost's own web panel, which never registers a tracker
 * through our own "create shipment" flow and so never gets webhook events
 * matched by provider_tracker_id). Uses the same two-factor match already
 * proven for Combined/Individual report grouping — last name + normalized
 * delivery address, since address alone risks combining unrelated people
 * who share an address (see shipmentGrouping.ts). Returns null on zero OR
 * multiple matches: given the real cost of attaching a stranger's tracking
 * to the wrong order in this domain, an ambiguous match is never guessed
 * at, only an exact, unique one is acted on.
 */
export function matchOrderForRecipient<T extends MatchableOrder>(candidates: T[], recipient: EasyPostAddress): T | null {
  if (!recipient.name || !recipient.street1 || !recipient.city || !recipient.state || !recipient.zip) return null;

  const recipientAddressKey = normalizeAddress({
    primary_street_address: recipient.street1,
    city: recipient.city,
    state: recipient.state,
    zip: recipient.zip,
  });

  const matches = candidates.filter(
    (order) => normalizeAddress(order) === recipientAddressKey && nameEndsWithSurname(recipient.name!, extractLastName(order)),
  );

  return matches.length === 1 ? matches[0]! : null;
}

// Orders with no shipment row yet (still in For Shipping) — a match here
// creates a brand-new shipments row.
export async function getPreShipmentCandidates(db: Kysely<Database>): Promise<Order[]> {
  return db
    .selectFrom("orders")
    .selectAll()
    .where("order_status", "in", ["ON_HOLD", "READY_TO_SHIP", "BATCHED"])
    .where("deleted_at", "is", null)
    .execute();
}

// Orders that already have a shipment row but no tracking number yet —
// e.g. a manual "mark as shipped" placeholder sitting in Shipped/Tracking
// waiting for a real label. A match here fills that row in rather than
// creating a new one (see linkOrderToTracker). Centralized here (not
// re-implemented per caller) after a real bug where the webhook's own
// auto-link path and the dashboard's manual sync each queried candidates
// independently and both missed this group — a blank Shipped row is
// invisible to a candidates query scoped only to pre-shipment orders.
export async function getBlankShippedCandidates(db: Kysely<Database>): Promise<Order[]> {
  return db
    .selectFrom("orders")
    .innerJoin("shipments", "shipments.order_id", "orders.id")
    .selectAll("orders")
    .where("shipments.tracking_number", "is", null)
    .where("orders.deleted_at", "is", null)
    .execute();
}

// Union of both candidate groups, deduped by order id — the full set any
// caller should search against unless it has a specific reason to narrow
// (e.g. "Refresh tracking" only wants blank-shipped orders, since that's
// the entire universe of "still needs a label" rows visible on Shipped).
export async function getAllUnlinkedCandidates(db: Kysely<Database>): Promise<Order[]> {
  const [preShipment, blankShipped] = await Promise.all([getPreShipmentCandidates(db), getBlankShippedCandidates(db)]);
  const byId = new Map<string, Order>();
  for (const o of [...preShipment, ...blankShipped]) byId.set(o.id, o);
  return Array.from(byId.values());
}

export interface AutoLinkEnvelope {
  eventId: string | null;
  eventType: string;
  eventTime: string;
  previousAttributes?: Record<string, unknown>;
}

export interface AutoLinkResult {
  shipmentId: string;
  wasNew: boolean;
}

/**
 * Shared by both the EasyPost webhook's auto-link path and the manual
 * "Sync now" action's active-search pass — same create-or-fill-in +
 * snapshot + audit sequence either way, just triggered differently (one
 * event at a time via webhook, or a batch of candidates via a button
 * click). `sync_flag` is set here so both paths get the same persistent,
 * dismissible badge on the affected row: 'NEW' for a shipment that didn't
 * exist before, 'UPDATED' for filling in a blank one that was already
 * visible (e.g. from a prior manual "mark as shipped").
 */
export async function linkOrderToTracker(
  db: Kysely<Database>,
  order: Pick<Order, "id" | "active_shipping_batch_id">,
  tracker: EasyPostTracker,
  envelope: AutoLinkEnvelope,
  auditContext: { userId: string | null; reason: string },
): Promise<AutoLinkResult | null> {
  const existingShipment = await db.selectFrom("shipments").selectAll().where("order_id", "=", order.id).executeTakeFirst();
  // A conflicting real tracking number already present is an unexplained
  // conflict, not a fill-in — leave it alone for a human to look at.
  if (existingShipment && existingShipment.tracking_number) return null;

  const nowIso = new Date().toISOString();
  const shipmentId = existingShipment?.id ?? crypto.randomUUID();
  const syncFlag = existingShipment ? "UPDATED" : "NEW";

  if (existingShipment) {
    await db
      .updateTable("shipments")
      .set({
        provider: "EASYPOST",
        provider_tracker_id: tracker.id,
        carrier: tracker.carrier,
        tracking_number: tracker.tracking_code,
        normalized_status: normalizeEasyPostStatus(tracker.status),
        provider_status: tracker.status,
        last_synced_at: nowIso,
        sync_flag: syncFlag,
      })
      .where("id", "=", shipmentId)
      .execute();
  } else {
    await db
      .insertInto("shipments")
      .values({
        id: shipmentId,
        order_id: order.id,
        shipping_batch_id: order.active_shipping_batch_id,
        provider: "EASYPOST",
        provider_tracker_id: tracker.id,
        carrier: tracker.carrier,
        tracking_number: tracker.tracking_code,
        normalized_status: normalizeEasyPostStatus(tracker.status),
        provider_status: tracker.status,
        label_created_at: nowIso,
        last_synced_at: nowIso,
        sync_flag: syncFlag,
      })
      .execute();
  }

  const newShipment = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirstOrThrow();

  await db
    .insertInto("shipment_events")
    .values({
      id: crypto.randomUUID(),
      shipment_id: shipmentId,
      provider_event_id: envelope.eventId,
      event_type: envelope.eventType,
      provider_status: tracker.status,
      normalized_status: null,
      event_time: envelope.eventTime,
      raw_payload: JSON.stringify({ description: envelope.eventType, previous_attributes: envelope.previousAttributes ?? {} }),
    })
    .execute();

  await applyTrackerSnapshot(db, newShipment, tracker);

  // A real label existing is ground truth regardless of our own order's
  // current status (including ON_HOLD) — reflecting that beats silently
  // leaving the order stuck showing as not-yet-shipped.
  await db.updateTable("orders").set({ order_status: "LABEL_CREATED", updated_at: nowIso }).where("id", "=", order.id).execute();

  await recordAudit(db, {
    userId: auditContext.userId,
    action: "SHIPMENT_AUTO_LINKED_FROM_EASYPOST",
    entityType: "ORDER",
    entityId: order.id,
    newValues: {
      shipmentId,
      trackerId: tracker.id,
      trackingNumber: tracker.tracking_code,
      carrier: tracker.carrier,
    },
    reason: auditContext.reason,
  });

  return { shipmentId, wasNew: !existingShipment };
}
