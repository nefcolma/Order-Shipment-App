/**
 * Editing an order's delivery details after it was loaded into the app (2026-10-30, state and phone added
 * 2026-11-25). Pure checks, so the rules are testable without a database: what may be typed, what counts as a
 * change, and what the reason must look like.
 *
 * Editable: Address 1 (the street — the apartment/unit number lives inside it in real data, see the 2026-10-26
 * Apt 96 / Apt 43 case), City, State, ZIP and Phone. The STATE decides which hold period applies, so the route
 * (worker/routes/orders.ts, PATCH /:orderId/address) recalculates the hold when it changes on an order that hasn't
 * shipped yet — this module only validates the value.
 *
 * A caller that doesn't send `state` or `primary_phone_raw` keeps what is on file (older open tabs send only the
 * street, city and ZIP).
 */
export const ADDRESS_MAX_STREET = 200;
export const ADDRESS_MAX_CITY = 100;
export const ADDRESS_MIN_REASON = 3;
export const ADDRESS_MAX_REASON = 500;
export const ADDRESS_MAX_PHONE = 40;

// Same shape the CET import accepts (worker/lib/cetValidation.ts): 5 digits, optionally followed by the +4.
const ZIP_RE = /^\d{5}(-?\d{4})?$/;

/** The 50 states, DC and the territories USPS delivers to. */
export const US_STATE_CODES = [
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA",
  "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR",
  "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY", "PR", "VI", "GU", "AS", "MP",
] as const;
const US_STATES = new Set<string>(US_STATE_CODES);

export interface AddressFields {
  primary_street_address: string | null;
  city: string | null;
  state: string;
  zip: string | null;
  primary_phone_raw: string | null;
}

export type AddressField = keyof AddressFields;

/** Only the fields that actually differ — what the UPDATE sets (the phone also sets its digits-only copy). */
export type AddressChanges = Partial<Record<AddressField, string | null>> & { primary_phone_normalized?: string | null };

export type AddressEditResult =
  | {
      ok: true;
      changes: AddressChanges;
      changedFields: AddressField[];
      /** The full details as they will be stored (changed or not). */
      next: Record<AddressField, string | null>;
      reason: string;
    }
  | { ok: false; message: string };

/** One line of text: inner runs of whitespace (including line breaks) collapse to one space, ends trimmed. */
function oneLine(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/** A 9-digit ZIP typed without the hyphen is stored in the usual 12345-6789 form. */
function normalizeZip(zip: string): string {
  return /^\d{9}$/.test(zip) ? `${zip.slice(0, 5)}-${zip.slice(5)}` : zip;
}

/** Digits only — how phones are compared and stored in primary_phone_normalized. */
export function phoneDigits(phone: string | null | undefined): string {
  return (phone ?? "").replace(/\D/g, "");
}

export function validateAddressEdit(
  input: { primary_street_address?: unknown; city?: unknown; state?: unknown; zip?: unknown; primary_phone_raw?: unknown; reason?: unknown },
  current: AddressFields,
): AddressEditResult {
  const street = oneLine(input.primary_street_address);
  const city = oneLine(input.city);
  const zip = normalizeZip(oneLine(input.zip));
  const state = input.state === undefined ? current.state : oneLine(input.state).toUpperCase();
  const phone = input.primary_phone_raw === undefined ? (current.primary_phone_raw ?? "").trim() : oneLine(input.primary_phone_raw);
  const reason = oneLine(input.reason);

  if (!street) return { ok: false, message: "Address 1 (street) is required." };
  if (street.length > ADDRESS_MAX_STREET) return { ok: false, message: `Address 1 can be at most ${ADDRESS_MAX_STREET} characters.` };
  if (!city) return { ok: false, message: "City is required." };
  if (city.length > ADDRESS_MAX_CITY) return { ok: false, message: `City can be at most ${ADDRESS_MAX_CITY} characters.` };
  if (!state) return { ok: false, message: "State is required." };
  if (!US_STATES.has(state)) return { ok: false, message: `"${state}" is not a US state code (use two letters, like NV).` };
  if (!zip) return { ok: false, message: "ZIP code is required." };
  if (!ZIP_RE.test(zip)) return { ok: false, message: `"${zip}" is not a valid ZIP code (use 5 digits, or ZIP+4 like 12345-6789).` };
  if (phone) {
    const digits = phoneDigits(phone);
    if (phone.length > ADDRESS_MAX_PHONE || !(digits.length === 10 || (digits.length === 11 && digits.startsWith("1")))) {
      return { ok: false, message: `"${phone}" is not a valid US phone number (10 digits, like 808-352-1013).` };
    }
  }
  if (reason.length < ADDRESS_MIN_REASON) return { ok: false, message: "A reason for the change is required." };
  if (reason.length > ADDRESS_MAX_REASON) return { ok: false, message: `The reason can be at most ${ADDRESS_MAX_REASON} characters.` };

  const next: Record<AddressField, string | null> = { primary_street_address: street, city, state, zip, primary_phone_raw: phone || null };
  const changedFields: AddressField[] = [];
  if (street !== (current.primary_street_address ?? "").trim()) changedFields.push("primary_street_address");
  if (city !== (current.city ?? "").trim()) changedFields.push("city");
  if (state !== current.state) changedFields.push("state");
  if (zip !== (current.zip ?? "").trim()) changedFields.push("zip");
  // The same digits in another format ("(808) 352-1013" vs "808-352-1013") is not a change.
  if (phoneDigits(phone) !== phoneDigits(current.primary_phone_raw)) changedFields.push("primary_phone_raw");
  if (changedFields.length === 0) {
    return { ok: false, message: "The details are the same as the ones already on file — change at least one field." };
  }
  const changes: AddressChanges = {};
  for (const f of changedFields) changes[f] = next[f];
  if (changedFields.includes("primary_phone_raw")) changes.primary_phone_normalized = phone ? phoneDigits(phone) : null;
  return { ok: true, changes, changedFields, next, reason };
}
