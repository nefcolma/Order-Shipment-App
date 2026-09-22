import type { Order } from "../db/types";

export function normalizeAddress(order: Pick<Order, "primary_street_address" | "city" | "state" | "zip">): string {
  const street = (order.primary_street_address ?? "").trim().toUpperCase().replace(/\s+/g, " ");
  const city = (order.city ?? "").trim().toUpperCase();
  const zip5 = (order.zip ?? "").trim().slice(0, 5);
  return `${street}|${city}|${order.state}|${zip5}`;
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
 * Groups orders by address + order date: two or more orders to the same
 * address, placed the same day, ship together ("Combined"); everything
 * else ships alone ("Individual"). Used for both the pre-shipment
 * prediction (report generation, the Add Order live-detect preview, and
 * tracking-number-propagation-to-siblings) and, as of 2026-09-14, the
 * already-shipped Shipped tab's own display — there's exactly one
 * definition of "combined" anywhere in this app now, not two that could
 * disagree with each other.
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
    for (const order of bucket) {
      result.push({ order, groupKey: key, groupSize: bucket.length, isCombined: bucket.length > 1 });
    }
  }
  return result;
}
