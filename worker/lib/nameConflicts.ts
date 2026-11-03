import type { Kysely } from "kysely";
import type { Database } from "../db/types";

/**
 * Conflicts on duplicate Order Numbers (2026-10-14, widened 2026-10-15).
 *
 * A CET row whose Order Number is already registered used to be skipped
 * outright and its data discarded. When the incoming NAME or DELIVERY ADDRESS
 * differs from what is on file, the row is now kept as an open
 * `DUPLICATE_NAME_CONFLICT` issue instead, so staff can pick which record to
 * keep (real case: 810230003835 stored as "Henley, Jill A" while the later file
 * said "Hensley, Jill A" — the correct one — and it was silently thrown away).
 * The issue code keeps its original name even though it now also covers an
 * address-only difference: renaming it would mean rebuilding import_issues
 * again (its CHECK list), for no behavioural gain.
 *
 * A duplicate that is the same person at the same address is unchanged: still
 * skipped as before — there is nothing to choose.
 */

export interface NameConflictIncoming {
  shippingRecipientName: string;
  shippingRecipientSource: "PURCHASER" | "BENEFICIARY";
  purchaserName: string;
  beneficiaryName: string;
  beneficiaryLastName: string;
  beneficiaryFirstName: string;
  beneficiaryMiddleName: string;
  beneficiaryPrefix: string;
  primaryStreetAddress: string;
  secondaryAddress: string;
  city: string;
  zip: string;
  /** 2-letter state of the uploaded row. Absent on conflicts recorded before 2026-10-15. */
  state?: string;
}

/** The slice of an existing order we compare an incoming row against. */
export interface ExistingNameFields {
  shipping_recipient_name: string | null;
  purchaser_name: string | null;
  beneficiary_name: string | null;
}

/**
 * Lowercase word tokens of a person's name, ignoring everything that is
 * not a letter or digit. That makes "Henley, Jill A", "Jill A Henley",
 * "Legacy_Jill A Henley" and a stray-quoted '"Jill A Henley"' all compare
 * as the same set — the same person is written all of these ways in this
 * data (CET stores "Last, First Middle", the Masterlist "First Last", and
 * the UI adds a "Legacy_" prefix to Legacy orders).
 */
export function nameTokens(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const withoutLegacyPrefix = raw.replace(/legacy_/gi, " ");
  const tokens = withoutLegacyPrefix
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0);
  return [...new Set(tokens)].sort();
}

/** Stable, order-independent key for a name — used to de-duplicate conflicts. */
export function nameKey(raw: string | null | undefined): string {
  return nameTokens(raw).join(" ");
}

/**
 * true when two names plausibly refer to the same person: identical token
 * sets, or one is a strict subset of the other with at least 2 tokens in the
 * smaller (so "Jill A Hensley" vs "Jill Hensley" — a dropped middle initial —
 * is NOT flagged, while "Henley" vs "Hensley" is). Two blank names are never
 * "the same" — a blank can't confirm anything.
 */
export function namesAreSamePerson(a: string | null | undefined, b: string | null | undefined): boolean {
  const ta = nameTokens(a);
  const tb = nameTokens(b);
  if (ta.length === 0 || tb.length === 0) return false;
  const sa = new Set(ta);
  const sb = new Set(tb);
  const [small, large] = sa.size <= sb.size ? [sa, sb] : [sb, sa];
  if (small.size < 2 && small.size !== large.size) return false;
  for (const t of small) if (!large.has(t)) return false;
  return true;
}

/**
 * true when the incoming name matches ANY of the name fields already on the
 * existing order. Checking all three (not just shipping_recipient_name)
 * avoids a false conflict when the same person is simply recorded as the
 * purchaser rather than the beneficiary on the stored order — e.g. orders
 * created before the 2026-09-17 Beneficiary-first change, or backfilled from
 * the Masterlist.
 */
export function incomingMatchesExisting(incomingName: string, existing: ExistingNameFields): boolean {
  return [existing.shipping_recipient_name, existing.purchaser_name, existing.beneficiary_name].some((n) =>
    namesAreSamePerson(incomingName, n),
  );
}

/** Lowercase letters/digits only, single-spaced — "1410 S. Acacia Ave." = "1410 S Acacia Ave". */
function squash(raw: string | null | undefined): string {
  return (raw ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Stable key for a delivery address: street + city + 5-digit ZIP. State is
 * deliberately left out — a state-only difference isn't a real address change,
 * and "Use new" never rewrites the state (it drives the hold period).
 */
export function addressKey(street: string | null | undefined, city: string | null | undefined, zip: string | null | undefined): string {
  return `${squash(street)}|${squash(city)}|${(zip ?? "").trim().slice(0, 5)}`;
}

/**
 * true when the uploaded delivery address genuinely differs from the one on
 * file. Street and city are compared when both sides have one; ZIP only when
 * BOTH have one — orders recovered from the Masterlist have no ZIP, and "no ZIP
 * on file" is missing data, not a different address.
 */
export function addressesDiffer(
  existing: { primary_street_address: string | null; city: string | null; zip: string | null },
  incoming: { primaryStreetAddress: string; city: string; zip: string },
): boolean {
  const differs = (a: string | null | undefined, b: string | null | undefined) => {
    const x = squash(a);
    const y = squash(b);
    return x !== "" && y !== "" && x !== y;
  };
  const zipA = (existing.zip ?? "").trim().slice(0, 5);
  const zipB = (incoming.zip ?? "").trim().slice(0, 5);
  return (
    differs(existing.primary_street_address, incoming.primaryStreetAddress) ||
    differs(existing.city, incoming.city) ||
    (zipA !== "" && zipB !== "" && zipA !== zipB)
  );
}

export function serializeIncoming(incoming: NameConflictIncoming): string {
  return JSON.stringify(incoming);
}

export function parseIncoming(raw: string | null): NameConflictIncoming | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<NameConflictIncoming>;
    if (typeof parsed.shippingRecipientName !== "string") return null;
    return {
      shippingRecipientName: parsed.shippingRecipientName,
      shippingRecipientSource: parsed.shippingRecipientSource === "PURCHASER" ? "PURCHASER" : "BENEFICIARY",
      purchaserName: parsed.purchaserName ?? "",
      beneficiaryName: parsed.beneficiaryName ?? "",
      beneficiaryLastName: parsed.beneficiaryLastName ?? "",
      beneficiaryFirstName: parsed.beneficiaryFirstName ?? "",
      beneficiaryMiddleName: parsed.beneficiaryMiddleName ?? "",
      beneficiaryPrefix: parsed.beneficiaryPrefix ?? "",
      primaryStreetAddress: parsed.primaryStreetAddress ?? "",
      secondaryAddress: parsed.secondaryAddress ?? "",
      city: parsed.city ?? "",
      zip: parsed.zip ?? "",
      ...(parsed.state ? { state: parsed.state } : {}),
    };
  } catch {
    return null;
  }
}

/** What the Shipments page needs to render one open conflict. */
export interface OpenNameConflict {
  issueId: string;
  orderId: string;
  incomingName: string;
  incomingAddress: string;
  /** What differs from the order on file — drives the highlighting in the review dialog. */
  nameDiffers: boolean;
  addressDiffers: boolean;
  sourceFile: string | null;
  detectedAt: string;
}

function formatIncomingAddress(incoming: NameConflictIncoming): string {
  const street = [incoming.primaryStreetAddress, incoming.secondaryAddress].filter((s) => s.trim()).join(", ");
  return [street, incoming.city, incoming.zip].filter((s) => s.trim()).join(" · ");
}

/**
 * Every currently-open name conflict, grouped by the existing order it
 * collides with. One query with no bound parameters on purpose: open
 * conflicts are few, and D1 breaks at ~100 bound parameters, so an
 * `IN (<order ids>)` lookup over a page of orders would 500 in production
 * (see CLAUDE.md, "D1 bound-parameter ceiling").
 */
export async function loadOpenNameConflicts(db: Kysely<Database>): Promise<Map<string, OpenNameConflict[]>> {
  const rows = await db
    .selectFrom("import_issues")
    .leftJoin("import_batches", "import_batches.id", "import_issues.import_batch_id")
    .leftJoin("orders", "orders.id", "import_issues.existing_order_id")
    .select([
      "import_issues.id as issueId",
      "import_issues.existing_order_id as orderId",
      "import_issues.incoming_value as incomingValue",
      "import_issues.created_at as detectedAt",
      "import_batches.original_filename as sourceFile",
      "orders.shipping_recipient_name as curName",
      "orders.purchaser_name as curPurchaser",
      "orders.beneficiary_name as curBeneficiary",
      "orders.primary_street_address as curStreet",
      "orders.city as curCity",
      "orders.zip as curZip",
    ])
    .where("import_issues.issue_code", "=", "DUPLICATE_NAME_CONFLICT")
    .where("import_issues.resolved_at", "is", null)
    .where("import_issues.existing_order_id", "is not", null)
    .orderBy("import_issues.created_at", "asc")
    .execute();

  const byOrder = new Map<string, OpenNameConflict[]>();
  for (const r of rows) {
    const incoming = parseIncoming(r.incomingValue);
    if (!incoming || !r.orderId) continue;
    const list = byOrder.get(r.orderId) ?? [];
    list.push({
      issueId: r.issueId,
      orderId: r.orderId,
      incomingName: incoming.shippingRecipientName,
      incomingAddress: formatIncomingAddress(incoming),
      nameDiffers: !incomingMatchesExisting(incoming.shippingRecipientName, {
        shipping_recipient_name: r.curName,
        purchaser_name: r.curPurchaser,
        beneficiary_name: r.curBeneficiary,
      }),
      addressDiffers: addressesDiffer(
        { primary_street_address: r.curStreet, city: r.curCity, zip: r.curZip },
        incoming,
      ),
      sourceFile: r.sourceFile,
      detectedAt: r.detectedAt,
    });
    byOrder.set(r.orderId, list);
  }
  return byOrder;
}

/**
 * Keys (see conflictKey) of every conflict ever recorded, open OR resolved.
 * Used by the CET import so re-uploading the same file doesn't re-raise a
 * conflict staff already looked at (a "Keep current" decision must stick).
 */
export async function loadKnownConflictKeys(db: Kysely<Database>): Promise<Set<string>> {
  const rows = await db
    .selectFrom("import_issues")
    .select(["existing_order_id", "incoming_value"])
    .where("issue_code", "=", "DUPLICATE_NAME_CONFLICT")
    .where("existing_order_id", "is not", null)
    .execute();
  const keys = new Set<string>();
  for (const r of rows) {
    const incoming = parseIncoming(r.incoming_value);
    if (incoming && r.existing_order_id) {
      keys.add(conflictKey(r.existing_order_id, incoming.shippingRecipientName, incoming.primaryStreetAddress, incoming.city, incoming.zip));
    }
  }
  return keys;
}

/**
 * "<existing order>|<incoming name>|<incoming address>" — the same uploaded row
 * produces the same key every time, whether it was recorded before or after
 * address differences became reviewable (the stored JSON always carried the
 * address), so a decision on a row sticks across re-uploads.
 */
export function conflictKey(
  existingOrderId: string,
  incomingName: string,
  street: string,
  city: string,
  zip: string,
): string {
  return `${existingOrderId}|${nameKey(incomingName)}|${addressKey(street, city, zip)}`;
}
