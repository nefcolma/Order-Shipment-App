import type { Order } from "../db/types";
import { dateKeyInZone } from "./centralTime";

/**
 * The "same delivery address" key used for Combined pairs and label matching.
 *
 * When the ZIP is known, the city is left out (2026-11-23): the same house is
 * often written with a neighborhood or a reservation name instead of the city
 * ("4469 Wawona St, Glassell 90065" vs "…, Los Angeles 90065"; "611 W Birch St,
 * Skokomish Nation 98584" vs "…, Shelton 98584"), and both pairs came out
 * Individual although they shipped in one box. Street + ZIP already pins the
 * house down. Without a ZIP (old Masterlist-recovered orders) the city is still
 * needed. Periods and commas in the street are ignored ("P.O. Box 222" =
 * "PO Box 222", "W. Farlington St" = "W Farlington St").
 */
export function normalizeAddress(order: Pick<Order, "primary_street_address" | "city" | "state" | "zip">): string {
  const street = (order.primary_street_address ?? "")
    .toUpperCase()
    .replace(/\./g, "")
    .replace(/,/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const zip5 = (order.zip ?? "").trim().slice(0, 5);
  if (zip5) return `${street}|${order.state}|${zip5}`;
  const city = (order.city ?? "").trim().toUpperCase();
  return `${street}|${city}|${order.state}|`;
}

/**
 * The calendar day an order was *placed* — "Order Date" in the UI, backed
 * by `sale_date`. Falls back to `sale_entry_date` (never null, per the
 * CET/Masterlist schema) only when `sale_date` itself is missing, rather
 * than leaving the same-day check unable to run at all.
 */
export function orderDateKey(order: Pick<Order, "sale_date" | "sale_entry_date">): string {
  return order.sale_date ?? order.sale_entry_date ?? "";
}

export interface GroupedOrder<T> {
  order: T;
  groupKey: string;
  groupSize: number;
  isCombined: boolean;
}

// Exported 2026-09-08 so the manual "Add Order" endpoint's live-detect
// preview (worker/routes/orders.ts) can build a draft order object with
// exactly this shape before the real order is ever inserted. The name
// fields are no longer read by groupingKey (see 2026-09-14 below) but stay
// in this type since every real call site already has them on hand from a
// full Order row — narrowing the type would gain nothing and would force
// unnecessary churn on every caller.
export type GroupableOrder = Pick<
  Order,
  | "shipping_recipient_source"
  | "beneficiary_last_name"
  | "purchaser_name"
  | "shipping_recipient_name"
  | "primary_street_address"
  | "city"
  | "state"
  | "zip"
  | "sale_date"
  | "sale_entry_date"
>;

/**
 * The single definition of "these two orders ship together" — same Order
 * Date + same normalized delivery address, nothing else. Exported so every
 * call site that needs this determination (pre-shipment prediction in
 * shippingBatches.ts/orders.ts/shipments.ts, and the Shipped tab's own
 * display in shipmentsDashboard.ts) shares one implementation instead of
 * each re-deriving it — duplicated copies of this exact logic have drifted
 * apart before in this app (see shipmentAutoLink.ts's candidate-query
 * history), so this is the one place it's allowed to live.
 *
 * 2026-09-30: this key alone decides WHETHER a set of orders could ship
 * together; it no longer decides how many actually do — see
 * MAX_COMBINED_GROUP_SIZE / groupOrdersForShipping below for the cap that
 * now also applies.
 *
 * 2026-09-14: explicit user correction, dropping BOTH signals this used to
 * also require:
 *   - Last name (added 2026-08-21, refined for hyphenated compounds and
 *     generational suffixes 2026-09-11): the user pointed out real
 *     "different last name, same address+date" cases in production that
 *     are genuinely combined (a funeral home submitting several unrelated
 *     families' orders together), and real "same last name, different
 *     address" cases that are NOT combined (the same funeral-home staff
 *     member entering orders for different branches) — the name on file
 *     tells you who the customer/beneficiary is, not who packed a box.
 *   - A shared tracking number as "ground truth" once one exists (added
 *     2026-09-07, tightened 2026-09-14 to also require a matching
 *     address): the user pointed out a tracking number is added long
 *     after the order itself is imported — sometimes weeks later, via a
 *     manual "mark as shipped" or a bulk data-recovery fix — and, as the
 *     2026-09-14 audit of real production data found, can even be
 *     accidentally duplicated across two completely unrelated orders. It
 *     is not a reliable signal for something that's actually decided at
 *     packing time from data the order has had since the day it was
 *     imported.
 * Order Date + delivery address are both known immediately and don't
 * depend on anything added later, so they're now the *only* signal, used
 * uniformly everywhere "Combined" is decided or displayed.
 */
export function groupingKey(order: GroupableOrder): string {
  return `${normalizeAddress(order)}|${orderDateKey(order)}`;
}

/**
 * Explicit 2026-10-05 rule: orders sharing an address + order date are
 * paired up — a Combined shipment is exactly 2 orders, never more; an
 * odd order out ships Individual. So 2 → one pair, 3 → a pair + 1
 * Individual, 4 → two pairs (all Combined), 5 → two pairs + 1 Individual,
 * and so on.
 *
 * History: 2026-09-30 set this to 4 (a "box of up to 4"), which still
 * satisfied the user's own example (5 orders → 4 Combined + 1 Individual)
 * but quietly shipped 3 orders at one address as one Combined group of 3.
 * The user corrected this directly from a real generated Smart-Combined
 * file: three same-address orders appeared together there when only two
 * of them had a shipping partner — "todos se deberían de agrupar en
 * pares". The value is the only thing that changed; the chunking
 * mechanism below was already general.
 */
export const MAX_COMBINED_GROUP_SIZE = 2;

/**
 * Groups orders by address + order date, then splits any group larger than
 * MAX_COMBINED_GROUP_SIZE into multiple chunks of at most that many orders
 * (see its own doc comment) — each chunk of 2 or more ships together
 * ("Combined"); a lone order (its own bucket, or a capacity leftover) ships
 * alone ("Individual"). Used for both the pre-shipment prediction (report
 * generation, the Add Order live-detect preview, and
 * tracking-number-propagation-to-siblings) and, as of 2026-09-14, the
 * already-shipped Shipped tab's own display — there's exactly one
 * definition of "combined" anywhere in this app now, not two that could
 * disagree with each other.
 *
 * WHICH specific orders land in which chunk is decided by a fixed,
 * deterministic sort applied internally (state, then shipping_recipient_name
 * — the same order the real generated report's own rows already use, see
 * fetchBatchEligibleOrders in shippingBatches.ts), never by the order the
 * caller happens to pass `orders` in. This matters once a group exceeds the
 * cap: without a single shared tie-break, the report-generation call site
 * (which decides the real, physically-printed grouping) and the Shipped
 * tab's own separate re-grouping-from-scratch call site could disagree
 * about which specific order is the odd one out — exactly the kind of
 * "two definitions of the same thing drift apart" bug this whole function
 * already exists to prevent for the Combined/Individual decision itself.
 * A caller never needs to pre-sort its own input for this to work.
 *
 * `groupKey` stays the plain address+date key when a group fits in one
 * chunk (the common case, unchanged from before this rule existed); once
 * a group splits into multiple chunks, each chunk gets its own distinct
 * `#N`-suffixed key so two orders in *different* chunks of the same real
 * address are never reported as sharing a group.
 */
export function groupOrdersForShipping<T extends GroupableOrder>(orders: T[]): GroupedOrder<T>[] {
  const buckets = new Map<string, T[]>();
  for (const order of orders) {
    const key = groupingKey(order);
    const list = buckets.get(key) ?? [];
    list.push(order);
    buckets.set(key, list);
  }

  const result: GroupedOrder<T>[] = [];
  for (const [key, bucket] of buckets) {
    const sortedBucket = [...bucket].sort((a, b) => {
      const stateCompare = (a.state ?? "").localeCompare(b.state ?? "");
      if (stateCompare !== 0) return stateCompare;
      return (a.shipping_recipient_name ?? "").localeCompare(b.shipping_recipient_name ?? "");
    });
    const needsChunking = sortedBucket.length > MAX_COMBINED_GROUP_SIZE;
    for (let start = 0; start < sortedBucket.length; start += MAX_COMBINED_GROUP_SIZE) {
      const chunk = sortedBucket.slice(start, start + MAX_COMBINED_GROUP_SIZE);
      const chunkKey = needsChunking ? `${key}#${start / MAX_COMBINED_GROUP_SIZE}` : key;
      for (const order of chunk) {
        result.push({ order, groupKey: chunkKey, groupSize: chunk.length, isCombined: chunk.length > 1 });
      }
    }
  }
  return result;
}

/**
 * Given `order` plus other real orders that might share its shipping
 * group, returns exactly the ones genuinely packed in the SAME physical
 * chunk as `order` under the MAX_COMBINED_GROUP_SIZE cap above — sharing
 * an address+date key is necessary but, once a group exceeds the cap, no
 * longer sufficient (see groupOrdersForShipping's own doc comment).
 * `candidates` need not already be filtered to the same groupingKey or
 * sorted — groupOrdersForShipping itself decides chunk membership
 * deterministically regardless of input order.
 */
export function findSiblingsInSameChunk<T extends GroupableOrder & { id: string }>(order: T, candidates: T[]): T[] {
  const key = groupingKey(order);
  const sameKeyCandidates = candidates.filter((o) => o.id !== order.id && groupingKey(o) === key);
  if (sameKeyCandidates.length === 0) return [];

  const grouped = groupOrdersForShipping([...sameKeyCandidates, order]);
  const ownEntry = grouped.find((g) => g.order === order);
  if (!ownEntry) return [];
  return grouped.filter((g) => g.groupKey === ownEntry.groupKey && g.order !== order).map((g) => g.order);
}

/**
 * Of a sibling order's shipments, the ones that are part of the SAME physical
 * package as `edited`: shipped the same Central day. An order can have several
 * shipments (a re-send under the same Order Number — 2026-10-15), and only the
 * one from the same day was boxed together; the others are different packages
 * that must keep their own tracking numbers when a tracking number is
 * propagated to "the combined order". A shipment with no date can't be
 * compared, so it stays in (the pre-existing behavior).
 */
export function sameDayShipments<T extends { label_created_at: string | null }>(
  edited: { label_created_at: string | null },
  siblingShipments: T[],
): T[] {
  if (!edited.label_created_at) return siblingShipments;
  const editedDay = dateKeyInZone(new Date(edited.label_created_at));
  return siblingShipments.filter(
    (s) => !s.label_created_at || dateKeyInZone(new Date(s.label_created_at)) === editedDay,
  );
}
