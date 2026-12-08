import type { Kysely } from "kysely";
import type { Database, Order, Shipment } from "../db/types";
import { extractLastName } from "./nameParsing";
import { nameTokens } from "./nameConflicts";
import { normalizeAddress } from "./shipmentGrouping";
import { normalizeEasyPostStatus } from "./shipmentStatus";
import { applyTrackerSnapshot, propagateStatusToOrder } from "./shipmentSync";
import { recordAudit } from "./audit";
import { getShipment, getTracker, type EasyPostAddress, type EasyPostTracker } from "./easypost";
import { findCombinedSiblingShipments } from "./combinedSiblings";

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
// Generational suffixes label names often carry after the surname
// ("LEGACY_LARRY E NUTT SR."): they are not part of the surname, so they must
// not stop "ends with NUTT" from matching (found 2026-10-16 — order
// 810230003748 "Nutt, Larry E, , Sr." never matched its own EasyPost label).
const SUFFIX_RE = /[\s,]+(JR|SR|II|III|IV|V)\.?$/i;
const SUFFIX_TOKENS = new Set(["jr", "sr", "ii", "iii", "iv", "v"]);

function stripNameSuffix(name: string): string {
  let out = name.trim();
  for (let i = 0; i < 3; i++) {
    const next = out.replace(SUFFIX_RE, "").trim();
    if (next === out) break;
    out = next;
  }
  return out;
}

function nameEndsWithSurname(fullName: string, surname: string): boolean {
  const normalizedFull = stripNameSuffix(fullName).toUpperCase();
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

  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) return null;

  // Two or more orders at the same address share the surname (a couple, a
  // parent and child — typically a Combined pair). Surname + address can't
  // pick one, but the label is addressed to ONE person: if exactly one
  // candidate's FULL name (every first/middle/last word) appears in the
  // label's name, that is an exact match, not a guess. Anything less — no
  // candidate or several — stays unmatched, as before.
  const labelTokens = new Set(nameTokens(recipient.name));
  const fullNameMatches = matches.filter((order) => {
    const tokens = nameTokens(order.shipping_recipient_name).filter((t) => !SUFFIX_TOKENS.has(t));
    return tokens.length >= 2 && tokens.every((t) => labelTokens.has(t));
  });
  return fullNameMatches.length === 1 ? fullNameMatches[0]! : null;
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

// Same two groups as getAllUnlinkedCandidates, but only orders in the label's
// own state + 5-digit ZIP — a match also needs the same normalized address, so
// nothing outside that ZIP can ever match, and the real-time webhook (one
// event per label, ~15/hour) no longer pulls ~2,000 whole order rows each time.
export async function getUnlinkedCandidatesNear(db: Kysely<Database>, state: string, zip: string): Promise<Order[]> {
  const zip5 = zip.trim().slice(0, 5);
  if (!zip5) return [];
  const [preShipment, blankShipped] = await Promise.all([
    db
      .selectFrom("orders")
      .selectAll()
      .where("order_status", "in", ["ON_HOLD", "READY_TO_SHIP", "BATCHED"])
      .where("deleted_at", "is", null)
      .where("state", "=", state.trim().toUpperCase())
      .where("zip", "like", `${zip5}%`)
      .execute(),
    db
      .selectFrom("orders")
      .innerJoin("shipments", "shipments.order_id", "orders.id")
      .selectAll("orders")
      .where("shipments.tracking_number", "is", null)
      .where("orders.deleted_at", "is", null)
      .where("orders.state", "=", state.trim().toUpperCase())
      .where("orders.zip", "like", `${zip5}%`)
      .execute(),
  ]);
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
/**
 * True when a person took this label off this order ("Clear & Revert" on the Shipped tab), so no automatic path —
 * the webhook, the label search, the Combined-partner fill or the own-label rule — may link it again (2026-11-25,
 * migration 0027). Matches on the tracker id or the tracking number, whichever the excluded label had.
 */
export async function isLinkExcluded(
  db: Kysely<Database>,
  orderId: string,
  tracker: Pick<EasyPostTracker, "id" | "tracking_code">,
): Promise<boolean> {
  const row = await db
    .selectFrom("shipment_link_exclusions")
    .select("id")
    .where("order_id", "=", orderId)
    .where((eb) =>
      eb.or([
        eb("provider_tracker_id", "=", tracker.id),
        ...(tracker.tracking_code ? [eb("tracking_number", "=", tracker.tracking_code)] : []),
      ]),
    )
    .executeTakeFirst();
  return Boolean(row);
}

export async function linkOrderToTracker(
  db: Kysely<Database>,
  order: Pick<Order, "id" | "active_shipping_batch_id">,
  tracker: EasyPostTracker,
  envelope: AutoLinkEnvelope,
  auditContext: { userId: string | null; reason: string },
  // An order can have several shipments (a re-send under the same Order
  // Number); when the caller already knows WHICH one this label belongs to,
  // pass it so we never fill in a different one.
  opts: { shipmentId?: string } = {},
): Promise<AutoLinkResult | null> {
  if (await isLinkExcluded(db, order.id, tracker)) return null;

  const existingShipment = opts.shipmentId
    ? await db.selectFrom("shipments").selectAll().where("id", "=", opts.shipmentId).where("order_id", "=", order.id).executeTakeFirst()
    : await db.selectFrom("shipments").selectAll().where("order_id", "=", order.id).executeTakeFirst();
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
    // OR IGNORE + the unique (order_id, provider_tracker_id) index (migration 0027): when the label search and the
    // webhook link the same label at the same moment, the second insert does nothing instead of a duplicate shipment.
    await db
      .insertInto("shipments")
      .orIgnore()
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

  const newShipment = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirst();
  // Not there = another run linked this label to this order a moment ago; nothing left to do.
  if (!newShipment) return null;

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

  // A real label existing is ground truth regardless of our own order's
  // current status (including ON_HOLD) — reflecting that beats silently
  // leaving the order stuck showing as not-yet-shipped. Done BEFORE the
  // snapshot and only from a pre-shipment status: until 2026-12-01 this ran
  // after it, unconditionally, and knocked every order whose label was
  // already delivered back to LABEL_CREATED (1,224 orders in production).
  await db
    .updateTable("orders")
    .set({ order_status: "LABEL_CREATED", updated_at: nowIso })
    .where("id", "=", order.id)
    .where("order_status", "in", ["ON_HOLD", "READY_TO_SHIP", "BATCHED", "HISTORICAL_UNRECONCILED"])
    .execute();

  await applyTrackerSnapshot(db, newShipment, tracker);
  // The row above was written with the tracker's status already, so the
  // snapshot sees "no change" and never moves the order: do it here.
  await propagateStatusToOrder(db, order.id, normalizeEasyPostStatus(tracker.status), nowIso);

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


/**
 * A Combined pair (same category + delivery address + order date, at most 2
 * orders — see worker/lib/shipmentGrouping.ts) is ONE physical package with
 * ONE label, and that label carries a single name. So after the label is linked
 * to one order, its pair partner(s) that are already marked shipped but still
 * have no tracking number get the SAME tracker — exactly what the manual
 * tracking-number edit already does (routes/shipments.ts), confirmed by the
 * owner 2026-10-16. A partner that already has a tracking number is never
 * touched, and only a partner's shipment from the same Central day counts.
 * Returns the ids of the partner orders that were linked.
 */
export async function linkCombinedPartners(
  db: Kysely<Database>,
  order: Order,
  linkedShipmentId: string,
  tracker: EasyPostTracker,
  auditContext: { userId: string | null },
): Promise<string[]> {
  const linked = await db.selectFrom("shipments").selectAll().where("id", "=", linkedShipmentId).executeTakeFirst();
  if (!linked) return [];

  const siblingShipments = await findCombinedSiblingShipments(db, order, linked);
  const partnerOrderIds: string[] = [];
  for (const sibling of siblingShipments) {
    if (sibling.tracking_number) continue;
    const partner = await db.selectFrom("orders").selectAll().where("id", "=", sibling.order_id).executeTakeFirst();
    if (!partner || partner.deleted_at) continue;

    const result = await linkOrderToTracker(
      db,
      partner,
      tracker,
      { eventId: null, eventType: "combined_partner", eventTime: new Date().toISOString() },
      { userId: auditContext.userId, reason: `Shipped in the same package as order ${order.contract_number} (Combined pair) — same tracking number.` },
      { shipmentId: sibling.id },
    );
    if (result) partnerOrderIds.push(partner.id);
  }
  return partnerOrderIds;
}


/* ------------------------------------------------------------------ */
/* "Own label wins" (2026-10-26)                                        */
/* ------------------------------------------------------------------ */
//
// A Combined pair is predicted from the CET data (same address + order date),
// and as soon as ONE label of the pair is found, linkCombinedPartners gives the
// partner the same tracker. When the prediction is wrong — the real case:
// orders 810230003807 / 810230003809 both said "Apt 96" in the CET file, so the
// app paired them, while staff bought TWO separate labels — the partner ends
// up holding somebody else's tracker and its own label is never linked (its
// order already "has" a tracking number, so it is no longer a candidate).
//
// The rule: an order whose shipment holds a tracker that is SHARED with another
// order ("borrowed") is a candidate again. If a label addressed to that order's
// own name turns up, and the shared label is positively addressed to the
// partner, the order is moved to its own label. Anything ambiguous leaves
// things exactly as they are.

/** The label date and the date staff marked the order shipped may differ by this much. */
export const OWN_LABEL_MAX_DAYS_APART = 3;

export interface BorrowedShipment {
  order: Order;
  shipment: Shipment;
  /** The other orders whose shipments carry the same tracking number. */
  partners: Order[];
}

export type SharedLabelOwner = "THIS_ORDER" | "PARTNER" | "UNKNOWN";

/**
 * Who is the shared label addressed to? Uses the same strict recipient match
 * as everything else — across the order AND its partner(s), so a couple with
 * the same surname is only decided when one full name is on the label. Returns
 * UNKNOWN on any doubt; only a clear PARTNER lets an order leave the shared label.
 */
export function classifySharedLabelOwner<T extends MatchableOrder & { id: string }>(
  order: T,
  partners: T[],
  sharedLabelRecipient: EasyPostAddress,
): SharedLabelOwner {
  const match = matchOrderForRecipient([order, ...partners], sharedLabelRecipient);
  if (!match) return "UNKNOWN";
  return match.id === order.id ? "THIS_ORDER" : "PARTNER";
}

/** Groups of shipments (≥2 different orders) that carry the same tracking number. Pure. */
export function sharedTrackingGroups(shipments: Shipment[]): Shipment[][] {
  const byTracking = new Map<string, Shipment[]>();
  for (const s of shipments) {
    if (!s.tracking_number) continue;
    const list = byTracking.get(s.tracking_number);
    if (list) list.push(s);
    else byTracking.set(s.tracking_number, [s]);
  }
  return [...byTracking.values()].filter((group) => new Set(group.map((s) => s.order_id)).size >= 2);
}

/**
 * Turns shared-tracking groups into borrowed-shipment candidates. A real
 * Combined package goes to ONE address, so a group whose orders have different
 * addresses is bad data (see the 2026-09-14 tracking collisions), not a pair —
 * it is skipped. Pure.
 */
export function toBorrowedShipments(groups: Shipment[][], ordersById: Map<string, Order>): BorrowedShipment[] {
  const out: BorrowedShipment[] = [];
  for (const group of groups) {
    const orders = group.map((s) => ordersById.get(s.order_id));
    if (orders.some((o) => !o)) continue;
    const addresses = new Set((orders as Order[]).map((o) => normalizeAddress(o)));
    if (addresses.size !== 1) continue;
    for (const shipment of group) {
      const order = ordersById.get(shipment.order_id)!;
      const partners = group
        .filter((s) => s.order_id !== shipment.order_id)
        .map((s) => ordersById.get(s.order_id)!)
        .filter((o, i, all) => all.findIndex((x) => x.id === o.id) === i);
      out.push({ order, shipment, partners });
    }
  }
  return out;
}

// Local on purpose: importing chunk from db/batch.ts would pull Cloudflare-only
// types into the pure tests that import this file.
function chunkIds<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function borrowedFromShipments(db: Kysely<Database>, shipments: Shipment[]): Promise<BorrowedShipment[]> {
  const groups = sharedTrackingGroups(shipments);
  if (groups.length === 0) return [];
  const ids = [...new Set(groups.flat().map((s) => s.order_id))];
  const ordersById = new Map<string, Order>();
  // Small chunks: D1 breaks at ~100 bound parameters (see CLAUDE.md).
  for (const part of chunkIds(ids, 50)) {
    const rows = await db.selectFrom("orders").selectAll().where("id", "in", part).where("deleted_at", "is", null).execute();
    for (const row of rows) ordersById.set(row.id, row);
  }
  return toBorrowedShipments(groups, ordersById);
}

/**
 * Shipments in a date window (optionally only around one state + ZIP) whose
 * tracking number is shared with another order's shipment. Needs a registered
 * tracker — without one there is no way to tell whose label it is.
 */
export async function loadBorrowedShipments(
  db: Kysely<Database>,
  opts: { fromIso: string; toIso: string; state?: string; zip?: string },
): Promise<BorrowedShipment[]> {
  let query = db
    .selectFrom("shipments")
    .innerJoin("orders", "orders.id", "shipments.order_id")
    .selectAll("shipments")
    .where("shipments.tracking_number", "is not", null)
    .where("shipments.provider_tracker_id", "is not", null)
    .where("shipments.label_created_at", ">=", opts.fromIso)
    .where("shipments.label_created_at", "<=", opts.toIso)
    .where("orders.deleted_at", "is", null);
  const zip5 = opts.zip?.trim().slice(0, 5);
  if (opts.state && zip5) {
    query = query.where("orders.state", "=", opts.state.trim().toUpperCase()).where("orders.zip", "like", `${zip5}%`);
  }
  return borrowedFromShipments(db, await query.execute());
}

/** The same, for the shipments of specific orders that just got a shared tracker. */
export async function loadBorrowedForOrders(db: Kysely<Database>, orderIds: string[], trackingNumber: string): Promise<BorrowedShipment[]> {
  if (orderIds.length === 0) return [];
  const shipments = await db
    .selectFrom("shipments")
    .selectAll()
    .where("order_id", "in", orderIds)
    .where("tracking_number", "=", trackingNumber)
    .where("provider_tracker_id", "is not", null)
    .execute();
  return borrowedFromShipments(db, shipments);
}

/**
 * Looks up who a shared label is addressed to (tracker → its Shipment →
 * to_address). One lookup per tracker per call; any failure answers null, which
 * classifies as UNKNOWN — never a reason to move an order.
 */
export function makeSharedLabelRecipientLookup(apiKey: string): (trackerId: string) => Promise<EasyPostAddress | null> {
  const cache = new Map<string, EasyPostAddress | null>();
  return async (trackerId) => {
    if (cache.has(trackerId)) return cache.get(trackerId)!;
    let address: EasyPostAddress | null = null;
    try {
      const tracker = await getTracker(apiKey, trackerId);
      if (tracker.shipment_id) address = (await getShipment(apiKey, tracker.shipment_id)).to_address;
    } catch {
      address = null;
    }
    cache.set(trackerId, address);
    return address;
  };
}

/**
 * Moves a borrowed shipment onto the order's own label. Returns true only when
 * it did: the new label is unused, it was bought within a few days of the
 * shipment, and the label the order currently holds is positively addressed to
 * its partner. Keeps the shipment's own dates (label_created_at, shipped_at).
 */
export async function relinkBorrowedShipmentToOwnLabel(
  db: Kysely<Database>,
  borrowed: BorrowedShipment,
  tracker: EasyPostTracker,
  lookupSharedRecipient: (trackerId: string) => Promise<EasyPostAddress | null>,
  auditContext: { userId: string | null; reason: string },
): Promise<boolean> {
  const { order, shipment, partners } = borrowed;
  if (!shipment.provider_tracker_id || shipment.provider_tracker_id === tracker.id) return false;

  const labelTime = Date.parse(tracker.created_at);
  const shippedTime = Date.parse(shipment.label_created_at ?? "");
  if (Number.isFinite(labelTime) && Number.isFinite(shippedTime) && Math.abs(labelTime - shippedTime) > OWN_LABEL_MAX_DAYS_APART * 86_400_000) return false;

  const inUse = await db.selectFrom("shipments").select("id").where("provider_tracker_id", "=", tracker.id).executeTakeFirst();
  if (inUse) return false;
  if (await isLinkExcluded(db, order.id, tracker)) return false;

  const sharedRecipient = await lookupSharedRecipient(shipment.provider_tracker_id);
  if (!sharedRecipient || classifySharedLabelOwner(order, partners, sharedRecipient) !== "PARTNER") return false;

  const nowIso = new Date().toISOString();
  await db
    .updateTable("shipments")
    .set({
      provider: "EASYPOST",
      provider_tracker_id: tracker.id,
      provider_shipment_id: tracker.shipment_id ?? null,
      carrier: tracker.carrier,
      tracking_number: tracker.tracking_code,
      normalized_status: normalizeEasyPostStatus(tracker.status),
      provider_status: tracker.status,
      last_synced_at: nowIso,
      sync_flag: "UPDATED",
      updated_at: nowIso,
    })
    .where("id", "=", shipment.id)
    .execute();

  const updated = await db.selectFrom("shipments").selectAll().where("id", "=", shipment.id).executeTakeFirstOrThrow();
  await db
    .insertInto("shipment_events")
    .values({
      id: crypto.randomUUID(),
      shipment_id: shipment.id,
      provider_event_id: null,
      event_type: "own_label",
      provider_status: tracker.status,
      normalized_status: null,
      event_time: nowIso,
      raw_payload: JSON.stringify({ description: "own_label", previous_tracking_number: shipment.tracking_number }),
    })
    .execute();
  await applyTrackerSnapshot(db, updated, tracker);

  await recordAudit(db, {
    userId: auditContext.userId,
    action: "SHIPMENT_RELINKED_TO_OWN_LABEL",
    entityType: "ORDER",
    entityId: order.id,
    previousValues: { trackingNumber: shipment.tracking_number, trackerId: shipment.provider_tracker_id },
    newValues: { shipmentId: shipment.id, trackerId: tracker.id, trackingNumber: tracker.tracking_code, carrier: tracker.carrier },
    reason: auditContext.reason,
  });
  return true;
}
