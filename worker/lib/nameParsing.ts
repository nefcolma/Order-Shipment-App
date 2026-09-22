import type { Order } from "../db/types";

function normalizeName(s: string): string {
  return s.trim().toUpperCase();
}

// A trailing generational suffix on a plain, comma-free "First Middle Last
// Suffix" name (e.g. "Jose A Ortiz Jr.") isn't the surname — but the naive
// "take the last whitespace token" heuristic used below can't tell the
// difference without this list. Found 2026-09-11: "Jose A Ortiz Jr." was
// extracting "JR." as the last name, silently failing to match his own
// spouse "Jacqueline E Ortiz" for Combined/Individual grouping.
const GENERATIONAL_SUFFIXES = new Set(["JR", "SR", "II", "III", "IV", "V"]);

function isGenerationalSuffix(token: string): boolean {
  return GENERATIONAL_SUFFIXES.has(token.trim().toUpperCase().replace(/\.$/, ""));
}

/** The last whitespace-separated token, skipping a trailing suffix like "Jr." */
function lastNameToken(parts: string[]): string {
  let i = parts.length - 1;
  while (i > 0 && isGenerationalSuffix(parts[i] ?? "")) i--;
  return parts[i] ?? "";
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
    if (parts.length > 0) return normalizeName(lastNameToken(parts));
  }

  const parts = order.shipping_recipient_name.trim().split(/\s+/);
  return normalizeName(lastNameToken(parts));
}

/**
 * Whether two already-extracted (normalized/uppercased) last names should
 * be treated as "the same family" for Combined/Individual purposes. Exact
 * match is the common case; also matches when one is a hyphenated compound
 * containing the other as a whole segment (e.g. "FOSTER-TURLEY" and
 * "TURLEY" — a spouse who kept a hyphenated maiden+married name next to one
 * who uses only one part). Found 2026-09-11 across 3 real family pairs in
 * the same bulk-shipped batch, none of which an exact string comparison
 * could ever catch. Deliberately a whole-segment match, not a substring
 * one, so e.g. "WILLIAM" never incorrectly matches "WILLIAMS".
 */
export function lastNamesMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const aParts = a.split("-");
  const bParts = b.split("-");
  return aParts.includes(b) || bParts.includes(a);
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
