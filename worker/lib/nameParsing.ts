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

/**
 * Reformats a "Last, First Middle[, ..., Suffix]" purchaser_name (the real
 * CET/database storage format — see extractLastName above) into the
 * "First Middle Last[ Suffix]" order confirmed against the user's real
 * Masterlist reference spreadsheet for its own "Bill To - Name" column
 * (e.g. "Legacy_David Lawrence Henry" — First "David" + Middle "Lawrence"
 * + Last "Henry", no comma, "Legacy_" concatenated directly). Only the
 * segment before the first comma is treated as the last name; any further
 * comma-separated segments (a trailing ", , Jr." has been seen in real
 * data) are appended as suffix tokens after the last name, in order,
 * skipping empty ones. A name with no comma at all (not the documented
 * format, but handled defensively) is returned unchanged — there's no
 * reliable way to know which token is the surname without the delimiter.
 */
export function formatBillToName(rawName: string): string {
  const commaIndex = rawName.indexOf(",");
  if (commaIndex <= 0) return rawName.trim();

  const lastName = rawName.slice(0, commaIndex).trim();
  const restSegments = rawName
    .slice(commaIndex + 1)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (restSegments.length === 0) return lastName;

  const [firstMiddle, ...suffixes] = restSegments;
  return [firstMiddle, lastName, ...suffixes]
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
