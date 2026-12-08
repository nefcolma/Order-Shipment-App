import type { Kysely } from "kysely";
import { isNonSmartLabel } from "./labelSource";
import type { Database, Order } from "../db/types";
import { listPurchasedShipments, getTracker, EasyPostError, type EasyPostShipmentWithTracker } from "./easypost";
import { findCombinedSiblingShipments } from "./combinedSiblings";
import {
  matchOrderForRecipient,
  linkOrderToTracker,
  linkCombinedPartners,
  loadBorrowedShipments,
  loadBorrowedForOrders,
  makeSharedLabelRecipientLookup,
  relinkBorrowedShipmentToOwnLabel,
  OWN_LABEL_MAX_DAYS_APART,
  type BorrowedShipment,
} from "./shipmentAutoLink";
import { normalizeAddress } from "./shipmentGrouping";

/**
 * Looks through recently-purchased EasyPost labels for ones that belong to
 * orders still missing a tracking number, and links them (same strict
 * name + address match the webhook uses, see shipmentAutoLink.ts).
 *
 * Why it is built in small, resumable steps (2026-10-16): the first version did
 * the whole job in ONE request. Against the real account that meant ~28 pages
 * of labels (EasyPost takes ~14 s per page of 100 — measured) plus ~20 D1
 * queries per linked order; the owner's first real click linked 541 orders and
 * then died around Cloudflare's 10,000-subrequest-per-invocation ceiling,
 * leaving the screen on "Refreshing…" forever with no result and no error.
 * Now one call scans ONE time slice and stops early (time or link budget),
 * handing back a `nextBeforeId` cursor; the caller (the Refresh button, or the
 * scheduled job) simply calls again until `nextBeforeId` is null. Every step is
 * idempotent — an order that was linked is no longer a candidate — so a failed
 * or repeated step is always safe.
 *
 * Time window: 45 days, in 4-day slices. EasyPost ends a `start_datetime`-only
 * window ONE MONTH after its start (found 2026-10-16: it made the old 180-day
 * lookback scan April–May), so every call passes an explicit end too.
 */
export const SEARCH_WINDOW_DAYS = 45;
export const SEARCH_CHUNK_DAYS = 4;
export const SEARCH_SLICE_COUNT = Math.ceil(SEARCH_WINDOW_DAYS / SEARCH_CHUNK_DAYS);

const MAX_PAGES_PER_CALL = 8;
const DEFAULT_TIME_BUDGET_MS = 40_000;
const DEFAULT_LINK_BUDGET = 40;

export interface LabelSliceResult {
  checked: number;
  newCount: number;
  updatedCount: number;
  /** Labels that matched an order by name + address but carry a non-Smart (web-store) reference, so were not linked. */
  skippedNonSmart?: number;
  /** null when this slice is finished; otherwise pass it back to continue. */
  nextBeforeId: string | null;
  /** Set when EasyPost could not be reached/answered — the caller must surface it. */
  listError?: string;
}

export async function scanLabelSlice(opts: {
  db: Kysely<Database>;
  apiKey: string;
  candidates: Order[];
  userId: string | null;
  sourceLabel: string;
  slice: number;
  beforeId?: string;
  timeBudgetMs?: number;
  linkBudget?: number;
}): Promise<LabelSliceResult> {
  const { db, apiKey, userId, sourceLabel, slice } = opts;
  const timeBudgetMs = opts.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS;
  const linkBudget = opts.linkBudget ?? DEFAULT_LINK_BUDGET;
  const result: LabelSliceResult = { checked: 0, newCount: 0, updatedCount: 0, nextBeforeId: null };

  const startDaysAgo = (slice + 1) * SEARCH_CHUNK_DAYS + 1 / 1440; // 1-minute overlap: a label on a boundary is never missed
  const endDaysAgo = slice * SEARCH_CHUNK_DAYS;

  // "Own label wins" (2026-10-26): orders that were given their Combined
  // partner's tracker are candidates again for a label addressed to themselves.
  // Only shipments from around this slice's dates can match such a label.
  const dayMs = 86_400_000;
  // An add-on to the normal linking: if it cannot be loaded, everything else
  // still works exactly as before.
  const borrowed = await loadBorrowedShipments(db, {
    fromIso: new Date(Date.now() - startDaysAgo * dayMs - OWN_LABEL_MAX_DAYS_APART * dayMs).toISOString(),
    toIso: new Date(Date.now() - endDaysAgo * dayMs + OWN_LABEL_MAX_DAYS_APART * dayMs).toISOString(),
  }).catch((err) => {
    console.error("own-label lookup failed", err);
    return [] as BorrowedShipment[];
  });
  if (opts.candidates.length === 0 && borrowed.length === 0) return result;
  const lookupSharedRecipient = makeSharedLabelRecipientLookup(apiKey);

  const knownTrackers = await db.selectFrom("shipments").select("provider_tracker_id").where("provider_tracker_id", "is not", null).execute();
  const knownTrackerIds = new Set(knownTrackers.map((r) => r.provider_tracker_id));

  // Candidates indexed by normalized delivery address: each label is compared
  // with the few orders at its address instead of every candidate. The match
  // itself is still matchOrderForRecipient — same two-factor rule, same
  // "never guess on an ambiguous match".
  const byAddress = new Map<string, Order[]>();
  for (const c of opts.candidates) {
    const key = normalizeAddress(c);
    const list = byAddress.get(key);
    if (list) list.push(c);
    else byAddress.set(key, [c]);
  }

  const borrowedByOrder = new Map<string, BorrowedShipment>();
  const borrowedByAddress = new Map<string, Order[]>();
  const addBorrowed = (entries: BorrowedShipment[]) => {
    for (const entry of entries) {
      if (borrowedByOrder.has(entry.order.id)) continue;
      borrowedByOrder.set(entry.order.id, entry);
      const key = normalizeAddress(entry.order);
      const list = borrowedByAddress.get(key);
      if (list) list.push(entry.order);
      else borrowedByAddress.set(key, [entry.order]);
    }
  };
  const removeBorrowedGroup = (trackingNumber: string | null) => {
    for (const [orderId, entry] of [...borrowedByOrder]) {
      if (entry.shipment.tracking_number !== trackingNumber) continue;
      borrowedByOrder.delete(orderId);
      const list = borrowedByAddress.get(normalizeAddress(entry.order));
      const i = list ? list.findIndex((o) => o.id === orderId) : -1;
      if (list && i >= 0) list.splice(i, 1);
    }
  };
  addBorrowed(borrowed);

  const removeFromIndex = (orderId: string) => {
    for (const list of byAddress.values()) {
      const i = list.findIndex((o) => o.id === orderId);
      if (i >= 0) {
        list.splice(i, 1);
        return;
      }
    }
  };

  const started = Date.now();
  let links = 0;
  let beforeId = opts.beforeId;

  for (let page = 0; page < MAX_PAGES_PER_CALL; page++) {
    let listed: Awaited<ReturnType<typeof listPurchasedShipments>>;
    try {
      listed = await listPurchasedShipments(apiKey, 100, beforeId, startDaysAgo, endDaysAgo);
    } catch (err) {
      result.listError = err instanceof EasyPostError ? `EasyPost answered ${err.status}: ${JSON.stringify(err.body)}` : "Could not reach EasyPost.";
      result.nextBeforeId = beforeId ?? null;
      return result;
    }
    if (listed.shipments.length === 0) return result;
    result.checked += listed.shipments.length;

    for (const label of listed.shipments as EasyPostShipmentWithTracker[]) {
      // A page can hold ~100 matches and each link is ~20 D1 round trips (a
      // page with 77 links took 118 s in production, 2026-10-16). Check the
      // budget INSIDE the page too, but only after at least one link so every
      // call makes progress; the next call re-reads this page and skips what
      // is already linked.
      if (links > 0 && Date.now() - started > timeBudgetMs) {
        result.checked -= listed.shipments.length; // this page will be counted again by the next call
        result.nextBeforeId = beforeId ?? null;
        return result;
      }
      const tracker = label.tracker;
      const to = label.to_address;
      if (!tracker || knownTrackerIds.has(tracker.id) || !to || !to.street1 || !to.city || !to.state || !to.zip) continue;
      const addressKey = normalizeAddress({ primary_street_address: to.street1, city: to.city, state: to.state, zip: to.zip });
      const atAddress = byAddress.get(addressKey) ?? [];
      const borrowedAtAddress = borrowedByAddress.get(addressKey) ?? [];
      if (atAddress.length === 0 && borrowedAtAddress.length === 0) continue;

      const matched = matchOrderForRecipient([...atAddress, ...borrowedAtAddress], to);
      if (!matched) continue;
      // Same surname + address is not enough when the label is a web-store one
      // (a Smart customer who also bought from UPD Urns) — see labelSource.ts.
      if (isNonSmartLabel(label.reference, matched.contract_number)) {
        result.skippedNonSmart = (result.skippedNonSmart ?? 0) + 1;
        continue;
      }

      // The label belongs to an order that is holding its partner's tracker:
      // move that order onto its own label (only when the partner clearly owns
      // the shared one — see relinkBorrowedShipmentToOwnLabel).
      const borrowedEntry = borrowedByOrder.get(matched.id);
      if (borrowedEntry) {
        knownTrackerIds.add(tracker.id);
        const previousTracking = borrowedEntry.shipment.tracking_number;
        const moved = await relinkBorrowedShipmentToOwnLabel(db, borrowedEntry, tracker, lookupSharedRecipient, {
          userId,
          reason: `Found via ${sourceLabel} — this order's own label (addressed to its recipient); it had been given the tracking number of its Combined partner's label.`,
        });
        if (!moved) {
          knownTrackerIds.delete(tracker.id);
          continue;
        }
        removeBorrowedGroup(previousTracking);
        result.updatedCount++;
        links++;
        continue;
      }

      // Claim the order and the tracker BEFORE the awaits below.
      removeFromIndex(matched.id);
      knownTrackerIds.add(tracker.id);

      const linked = await linkOrderToTracker(
        db,
        matched,
        tracker,
        { eventId: null, eventType: "label_search", eventTime: new Date().toISOString() },
        { userId, reason: `Found via ${sourceLabel} — matched by recipient name + delivery address.` },
      );
      if (!linked) {
        // e.g. it already has a real tracking number — leave it alone.
        knownTrackerIds.delete(tracker.id);
        continue;
      }
      links++;
      if (linked.wasNew) result.newCount++;
      else result.updatedCount++;

      // One label covers a Combined pair: give the partner the same tracker.
      const partners = await linkCombinedPartners(db, matched, linked.shipmentId, tracker, { userId });
      for (const partnerId of partners) removeFromIndex(partnerId);
      result.updatedCount += partners.length;
      links += partners.length;
      // The pair now shares this tracker: each one is a candidate for its OWN
      // label if that turns up later in this scan.
      if (partners.length > 0) addBorrowed(await loadBorrowedForOrders(db, [matched.id, ...partners], tracker.tracking_code));
    }

    beforeId = listed.shipments[listed.shipments.length - 1]!.id;
    if (!listed.has_more) return result;
    if (Date.now() - started > timeBudgetMs || links >= linkBudget) {
      result.nextBeforeId = beforeId;
      return result;
    }
  }

  result.nextBeforeId = beforeId ?? null; // page budget reached, slice not finished
  return result;
}


const PARTNER_SCAN_PER_CALL = 150;
const PARTNER_FILL_PER_CALL = 25;

/**
 * Backfill for Combined pairs: finds shipments that are still blank but whose
 * pair partner (same package — see combinedSiblings.ts) already has a tracking
 * number, and gives them the partner's tracker. Needed because orders linked
 * BEFORE the pair rule existed (the owner's first Refresh click linked 541 on
 * 2026-10-16) never revisit their partner: their label is already "known".
 * Re-fetches the tracker from EasyPost (not a field copy) so the partner's order
 * status is propagated through the normal path. Bounded + resumable by id:
 * returns `nextAfterId` while there is more to scan. Never overwrites a
 * tracking number, never touches a partner with two different sibling numbers.
 */
export async function fillBlankPartnersChunk(opts: {
  db: Kysely<Database>;
  apiKey: string;
  userId: string | null;
  afterId?: string;
}): Promise<{ scanned: number; filled: number; failed: number; nextAfterId: string | null }> {
  const { db, apiKey, userId } = opts;
  let query = db
    .selectFrom("shipments")
    .innerJoin("orders", "orders.id", "shipments.order_id")
    .selectAll("shipments")
    .where("shipments.tracking_number", "is", null)
    .where("orders.deleted_at", "is", null)
    .where("orders.category", "is not", null)
    .orderBy("shipments.id", "asc")
    .limit(PARTNER_SCAN_PER_CALL);
  if (opts.afterId) query = query.where("shipments.id", ">", opts.afterId);
  const blanks = await query.execute();

  const result = { scanned: 0, filled: 0, failed: 0, nextAfterId: null as string | null };
  for (const blank of blanks) {
    result.scanned++;
    result.nextAfterId = blank.id;
    try {
      const order = await db.selectFrom("orders").selectAll().where("id", "=", blank.order_id).executeTakeFirst();
      if (!order) continue;
      const siblings = await findCombinedSiblingShipments(db, order, blank);
      const tracked = siblings.filter((sib) => sib.tracking_number && sib.provider_tracker_id);
      const distinct = new Set(tracked.map((sib) => sib.tracking_number));
      if (distinct.size !== 1) continue;

      const source = tracked[0]!;
      const partnerOrder = await db.selectFrom("orders").selectAll().where("id", "=", source.order_id).executeTakeFirst();
      const tracker = await getTracker(apiKey, source.provider_tracker_id!);
      const linked = await linkOrderToTracker(
        db,
        order,
        tracker,
        { eventId: null, eventType: "combined_partner", eventTime: new Date().toISOString() },
        { userId, reason: `Shipped in the same package as order ${partnerOrder?.contract_number ?? "its pair partner"} (Combined pair) — same tracking number.` },
        { shipmentId: blank.id },
      );
      if (linked) result.filled++;
    } catch {
      result.failed++;
    }
    if (result.filled >= PARTNER_FILL_PER_CALL) return result;
  }
  if (blanks.length < PARTNER_SCAN_PER_CALL) result.nextAfterId = null; // reached the end
  return result;
}
