/**
 * What the "Order Status" column/dropdown should DISPLAY for a For Shipping
 * row — confirmed with the user 2026-09-02, and verified directly against
 * real production data before implementing:
 *
 *   - "Hold" is NOT the routine, automatically-computed state-mandated
 *     waiting period — an order still inside that wait, not yet due, is
 *     just normal, in-progress "Awaiting Shipment".
 *   - "Hold" is reserved for an order that's genuinely overdue (its
 *     Expected Ship Date already passed and it still hasn't shipped —
 *     confirmed against 10 real production orders that already show this
 *     correctly today, e.g. the restored historical book/urn holds), or
 *     one a staff member deliberately re-flagged with a real business
 *     reason (e.g. "customer said they'll be away, reschedule") via the
 *     Hold/Release toggle — as opposed to just a ±1-day admin nudge on an
 *     order that's otherwise still automatically waiting (that nudge sets
 *     `hold_override_days`, which is what distinguishes it).
 *
 * This is purely a DISPLAY rule. The underlying `order_status` enum and the
 * real hold-period ENFORCEMENT (the row's selection checkbox stays
 * disabled while an order is still within its real, automatically-computed
 * wait) are completely unchanged — see ForShippingTable /
 * SmartAccessShipmentsDashboardPage's own for-shipping table.
 *
 * Shared between the staff page and the Smart Access mirror (same
 * precedent as src/lib/primaryStates.ts) so the two can never show a
 * different label for the same order.
 */
export interface ForShippingStatusFields {
  order_status: string;
  daysBeforeShipping: number;
  hold_override_days: number | null;
  hold_override_reason: string | null;
}

export function forShippingDisplayStatus(order: ForShippingStatusFields): "Hold" | "Awaiting Shipment" {
  if (order.order_status !== "ON_HOLD") return "Awaiting Shipment";
  // Vencido — already past its Expected Ship Date, still hasn't shipped.
  if (order.daysBeforeShipping < 0) return "Hold";
  // A real, deliberate re-hold (reason + a real business decision), not
  // just a ±1-day nudge on an otherwise still-automatically-waiting order.
  if (order.hold_override_days == null && order.hold_override_reason != null) return "Hold";
  // Still inside its normal, automatically-computed legal wait — not due yet.
  return "Awaiting Shipment";
}
