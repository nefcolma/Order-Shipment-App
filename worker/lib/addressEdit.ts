/**
 * Editing an order's delivery address after it was loaded into the app (2026-10-30). Pure checks, so the rules
 * are testable without a database: what may be typed, what counts as a change, and what the reason must look like.
 *
 * What can be edited is Address 1 (the street — the apartment/unit number lives inside it in real data, see the
 * 2026-10-26 Apt 96 / Apt 43 case), City and ZIP. The STATE is deliberately not editable here: it decides which
 * hold period applies, so changing it silently could release an order early or hold it needlessly (the same
 * reason a differing state is refused when an upload is applied over an existing order — see
 * worker/routes/orders.ts, STATE_DIFFERS).
 */
export const ADDRESS_MAX_STREET = 200;
export const ADDRESS_MAX_CITY = 100;
export const ADDRESS_MIN_REASON = 3;
export const ADDRESS_MAX_REASON = 500;

// Same shape the CET import accepts (worker/lib/cetValidation.ts): 5 digits, optionally followed by the +4.
const ZIP_RE = /^\d{5}(-?\d{4})?$/;

export interface AddressFields {
  primary_street_address: string | null;
  city: string | null;
  zip: string | null;
}

export type AddressField = keyof AddressFields;

export type AddressEditResult =
  | {
      ok: true;
      /** Only the fields that actually differ — what the UPDATE sets. */
      changes: Partial<Record<AddressField, string>>;
      changedFields: AddressField[];
      /** The full address as it will be stored (changed or not). */
      next: Record<AddressField, string>;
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

export function validateAddressEdit(
  input: { primary_street_address?: unknown; city?: unknown; zip?: unknown; reason?: unknown },
  current: AddressFields,
): AddressEditResult {
  const street = oneLine(input.primary_street_address);
  const city = oneLine(input.city);
  const zip = normalizeZip(oneLine(input.zip));
  const reason = oneLine(input.reason);

  if (!street) return { ok: false, message: "Address 1 (street) is required." };
  if (street.length > ADDRESS_MAX_STREET) return { ok: false, message: `Address 1 can be at most ${ADDRESS_MAX_STREET} characters.` };
  if (!city) return { ok: false, message: "City is required." };
  if (city.length > ADDRESS_MAX_CITY) return { ok: false, message: `City can be at most ${ADDRESS_MAX_CITY} characters.` };
  if (!zip) return { ok: false, message: "ZIP code is required." };
  if (!ZIP_RE.test(zip)) return { ok: false, message: `"${zip}" is not a valid ZIP code (use 5 digits, or ZIP+4 like 12345-6789).` };
  if (reason.length < ADDRESS_MIN_REASON) return { ok: false, message: "A reason for the change is required." };
  if (reason.length > ADDRESS_MAX_REASON) return { ok: false, message: `The reason can be at most ${ADDRESS_MAX_REASON} characters.` };

  const next: Record<AddressField, string> = { primary_street_address: street, city, zip };
  const stored: Record<AddressField, string> = {
    primary_street_address: (current.primary_street_address ?? "").trim(),
    city: (current.city ?? "").trim(),
    zip: (current.zip ?? "").trim(),
  };
  const changedFields = (Object.keys(next) as AddressField[]).filter((f) => next[f] !== stored[f]);
  if (changedFields.length === 0) {
    return { ok: false, message: "The address is the same as the one already on file — change at least one field." };
  }
  const changes: Partial<Record<AddressField, string>> = {};
  for (const f of changedFields) changes[f] = next[f];
  return { ok: true, changes, changedFields, next, reason };
}
