import type { Kysely } from "kysely";
import type { Database, Order, Shipment } from "../db/types";
import { findSiblingsInSameChunk, sameDayShipments } from "./shipmentGrouping";

/**
 * Finds other orders that ship *combined* with the given one — same
 * category, same normalized delivery address, same order date (2026-09-14:
 * no longer also same last name — explicit user correction, see
 * groupingKey()'s own doc comment in worker/lib/shipmentGrouping.ts, shared
 * here so this can never drift from that one definition), AND (2026-09-30)
 * genuinely in the same pair (2026-10-05: MAX_COMBINED_GROUP_SIZE is 2,
 * so a combined package is exactly two orders) —
 * sharing an address+date is no longer enough on its own once 3+ real
 * orders share it, see findSiblingsInSameChunk's own doc comment — and
 * that already have their own shipments row. A combined shipment is
 * physically one package, so it can only ever have one real tracking
 * number; this is how the tracking-number endpoint below finds the
 * sibling shipment(s) to keep in sync rather than letting them silently
 * drift to different numbers (or, worse, syncing a number onto an order
 * that's actually shipping in a *different* physical package once the cap
 * splits one real address+date group into more than one).
 */
export async function findCombinedSiblingShipments(db: Kysely<Database>, order: Order, editedShipment: Shipment) {
  if (!order.category) return [];

  const candidates = await db
    .selectFrom("orders")
    .selectAll()
    .where("id", "!=", order.id)
    .where("category", "=", order.category)
    .where("city", "=", order.city)
    .where("state", "=", order.state)
    .where("zip", "=", order.zip)
    .execute();

  const siblingOrders = findSiblingsInSameChunk(order, candidates);
  if (siblingOrders.length === 0) return [];

  const siblingShipments = await db
    .selectFrom("shipments")
    .selectAll()
    .where(
      "order_id",
      "in",
      siblingOrders.map((o) => o.id),
    )
    .execute();

  // An order can now have several shipments (a re-send under the same Order
  // Number — 2026-10-15). A combined package is one box shipped on one day, so
  // only the sibling's shipment from the SAME Central day is part of it; its
  // earlier or later shipments are different packages and must keep their own
  // tracking numbers. (Without this, editing a re-send's tracking number would
  // silently overwrite the sibling order's original shipment.)
  return sameDayShipments(editedShipment, siblingShipments);
}
