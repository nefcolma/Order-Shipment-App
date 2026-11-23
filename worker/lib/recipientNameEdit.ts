/**
 * Editing an order's shipping recipient name after it was loaded into the app (2026-11-09) — a customer can ask
 * Logistics to change who the package is addressed to. Pure checks, so the rules are testable without a database.
 *
 * Only `shipping_recipient_name` changes: it is the "Ship To - Name" on the Shipments tables and the Delivery
 * Address/Name on the generated shipping reports. The purchaser and beneficiary fields are what the CET file said
 * about the sale and stay as they were.
 *
 * The "Legacy_" prefix is never stored — the app adds it when it shows or prints a Legacy order's name — so one typed
 * at the start of the name is dropped instead of being doubled up.
 */
export const RECIPIENT_NAME_MAX = 150;
export const RECIPIENT_NAME_MIN_REASON = 3;
export const RECIPIENT_NAME_MAX_REASON = 500;

export type RecipientNameEditResult =
  | { ok: true; name: string; reason: string }
  | { ok: false; message: string };

/** One line of text: inner runs of whitespace (including line breaks) collapse to one space, ends trimmed. */
function oneLine(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/** The name as it would be stored: one line, without a leading "Legacy_" the person may have copied from the screen. */
export function normalizeRecipientName(value: unknown): string {
  return oneLine(value).replace(/^legacy_\s*/i, "").trim();
}

export function validateRecipientNameEdit(
  input: { name?: unknown; reason?: unknown },
  currentName: string | null,
): RecipientNameEditResult {
  const name = normalizeRecipientName(input.name);
  const reason = oneLine(input.reason);

  if (!name) return { ok: false, message: "The recipient name is required." };
  if (name.length > RECIPIENT_NAME_MAX) return { ok: false, message: `The name can be at most ${RECIPIENT_NAME_MAX} characters.` };
  if (reason.length < RECIPIENT_NAME_MIN_REASON) return { ok: false, message: "A reason for the change is required." };
  if (reason.length > RECIPIENT_NAME_MAX_REASON) {
    return { ok: false, message: `The reason can be at most ${RECIPIENT_NAME_MAX_REASON} characters.` };
  }
  if (name === oneLine(currentName)) {
    return { ok: false, message: "The name is the same as the one already on file — change it before saving." };
  }
  return { ok: true, name, reason };
}
