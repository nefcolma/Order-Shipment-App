import type { Order } from "../db/types";

function normalizeName(s: string): string {
  return s.trim().toUpperCase();
}

/**
 * Extracts a normalized last name for Combined/Individual grouping (spec
 * clarification: same last name + same delivery address = ship together).
 * Prefers the CET's own parsed "Beneficiary -Last Name" column when the
 * recipient is the beneficiary; real purchaser_name data is formatted
 * "Last, First Middle" (e.g. "Ciapusci, Thomas Edward"), so that's the
 * fallback parse target.
 */
export function extractLastName(
  order: Pick<Order, "shipping_recipient_source" | "beneficiary_last_name" | "purchaser_name" | "shipping_recipient_name">,
): string {
  if (order.shipping_recipient_source === "BENEFICIARY" && order.beneficiary_last_name) {
    return normalizeName(order.beneficiary_last_name);
  }

  if (order.purchaser_name) {
    const commaIndex = order.purchaser_name.indexOf(",");
    if (commaIndex > 0) {
      return normalizeName(order.purchaser_name.slice(0, commaIndex));
    }
    const parts = order.purchaser_name.trim().split(/\s+/);
    if (parts.length > 0) return normalizeName(parts[parts.length - 1] ?? "");
  }

  const parts = order.shipping_recipient_name.trim().split(/\s+/);
  return normalizeName(parts[parts.length - 1] ?? "");
}
