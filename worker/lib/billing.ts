/**
 * Weekly Smart invoice engine — pure functions (no DB, no network) so the rules
 * can be unit-tested against the real invoices Odoo produced.
 *
 * What the owner described and the real sample invoices (INV/2026/01945-01954)
 * confirmed, 2026-10-20:
 *  - One invoice per LOCATION per week. The location is the first 4 digits of
 *    the Order Number; the customer is "Smart Cremation NNNN". Orders without
 *    a usable number (urn-only "Smart Order" sales) go on the generic
 *    "Smart Cremation" invoice.
 *  - The week is Friday..Thursday (Central), every shipment labeled in it.
 *  - Per order, three lines in this order: Prepaid, Urn, and — Legacy only —
 *    the QR code. Each is labeled "{Order Number} - {MM/DD/YYYY}" (the label
 *    date). An order that is ONLY an urn (Remarks "1 URN") has no prepaid line
 *    and instead gets a $1.50 handling fee, because handling is built into the
 *    prepaid price but not into the urn's.
 *  - "Shipping Fee": one per order (even inside a combined pair), as a single
 *    summary line (quantity = number of orders).
 *  - "Combined Shipments Discount": −$3 per order that ships in a combined pair
 *    (a pair costs 2 × 19.49 − 6), one summary line.
 *  - PO Box Address Fee: $15 per order shipped to a PO Box.
 *  - Payment terms 45 days; no taxes.
 * Book-only shipping, address-correction and return-label charges are NOT
 * automatic: they are manual lines the editor offers as presets.
 */

/** First Friday the dashboard bills. Everything labeled before this was billed in Odoo. */
export const BILLING_GO_LIVE_DATE = "2026-10-16";
export const PAYMENT_TERMS_DAYS = 45;
/** The app's own series, "INV-SC/2026/00001": starts with INV like Odoo's so it stays familiar, but is a different series. */
export const INVOICE_NUMBER_PREFIX = "INV-SC";
export const GENERAL_LOCATION = "GENERAL";

export type LineKind = "ORDER_ITEM" | "SHIPPING" | "COMBINED_DISCOUNT" | "HANDLING" | "PO_BOX" | "MANUAL";
export const LINE_KINDS: readonly LineKind[] = ["ORDER_ITEM", "SHIPPING", "COMBINED_DISCOUNT", "HANDLING", "PO_BOX", "MANUAL"];

export interface InvoiceLine {
  kind: LineKind;
  description: string;
  /** Editor-only hint (Prepaid / Urn / QR ...); never printed. */
  productLabel: string | null;
  quantity: number;
  unitPrice: number;
  /** round(quantity × unitPrice, 2) */
  amount: number;
  orderId: string | null;
}

/** Amounts, all read from the editable Smart Charges table by code (see loadFeeSchedule). */
export interface FeeSchedule {
  prepaid: number;
  urn: number;
  qr: number;
  shipping: number;
  /** Positive number; applied as a negative line. */
  combinedDiscount: number;
  poBox: number;
  handling: number;
  bookShipping: number;
  addressCorrection: number;
  returnHandling: number;
}

export interface BillableOrder {
  orderId: string;
  contractNumber: string;
  category: "SMART" | "LEGACY";
  /** Central calendar day the label was made, YYYY-MM-DD. */
  labelDate: string;
  isCombined: boolean;
  isPoBox: boolean;
  isUrnOnly: boolean;
  /** Delivery address on one line (formatBillingAddress); printed under the order so PO Box orders can be spotted. */
  address?: string | null;
}

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function lineAmount(quantity: number, unitPrice: number): number {
  return round2(quantity * unitPrice);
}

export function sumLines(lines: Array<{ amount: number }>): number {
  return round2(lines.reduce((total, l) => total + l.amount, 0));
}

/** "2026-10-15" -> "10/15/2026" */
export function formatUsDate(dateKey: string): string {
  const [y, m, d] = dateKey.split("-");
  return `${m}/${d}/${y}`;
}

/** First 4 digits of the Order Number, or GENERAL when there isn't a usable one. */
export function locationCodeFor(contractNumber: string | null | undefined): string {
  const m = /^(\d{4})\d+/.exec((contractNumber ?? "").trim());
  return m ? m[1]! : GENERAL_LOCATION;
}

export function customerNameFor(locationCode: string): string {
  return locationCode === GENERAL_LOCATION ? "Smart Cremation" : `Smart Cremation ${locationCode}`;
}

/**
 * "1 URN" / "URN" / "urn only": the order is just the urn. Deliberately strict
 * — a wrong guess changes the invoice total (drops the prepaid line, adds
 * handling), so anything more elaborate ("1 urn, 1 book", "hold urn") is left
 * as a normal order for the person preparing the invoice to adjust by hand.
 */
export function isUrnOnlyRemark(remarks: string | null | undefined): boolean {
  return /^\s*(?:1\s*x?\s*)?urn(?:\s+only)?\s*[.!]?\s*$/i.test(remarks ?? "");
}

/**
 * The delivery address on one line for an invoice: "Street, Unit, City, ST 12345". The secondary line is kept only
 * when it is a real one — Legacy orders carry the literal "Legacy Link" there (a CET convention, not an address).
 */
export function formatBillingAddress(
  street: string | null | undefined,
  secondary: string | null | undefined,
  city: string | null | undefined,
  state: string | null | undefined,
  zip: string | null | undefined,
): string | null {
  const clean = (v: string | null | undefined) => (v ?? "").replace(/\s+/g, " ").trim();
  const second = clean(secondary);
  const parts = [clean(street), /^legacy link$/i.test(second) ? "" : second, clean(city), [clean(state), clean(zip)].filter(Boolean).join(" ")];
  const text = parts.filter(Boolean).join(", ");
  return text || null;
}

export function isPoBoxAddress(street: string | null | undefined, secondary?: string | null): boolean {
  return /\b(?:p\.?\s?o\.?\s?box|post\s+office\s+box)\b/i.test(`${street ?? ""} ${secondary ?? ""}`);
}

// ---- dates (all on YYYY-MM-DD keys, UTC arithmetic at noon so DST never matters) ----

function keyToDate(key: string): Date {
  return new Date(`${key}T12:00:00Z`);
}

export function addDays(dateKey: string, days: number): string {
  const d = keyToDate(dateKey);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function isThursday(dateKey: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(dateKey) && keyToDate(dateKey).getUTCDay() === 4;
}

export function thursdayOnOrAfter(dateKey: string): string {
  const day = keyToDate(dateKey).getUTCDay();
  return addDays(dateKey, (4 - day + 7) % 7);
}

/** The Friday that starts the week ending on this Thursday. */
export function weekStartFor(weekEnd: string): string {
  return addDays(weekEnd, -6);
}

/** First Thursday the dashboard can bill (the week that starts on the go-live Friday). */
export function firstBillingWeekEnd(): string {
  return addDays(BILLING_GO_LIVE_DATE, 6);
}

export function dueDateFor(invoiceDate: string, termsDays: number = PAYMENT_TERMS_DAYS): string {
  return addDays(invoiceDate, termsDays);
}

export function formatInvoiceNumber(year: number, n: number): string {
  return `${INVOICE_NUMBER_PREFIX}/${year}/${String(n).padStart(5, "0")}`;
}

// ---- lines ----

function line(partial: Omit<InvoiceLine, "amount">): InvoiceLine {
  return { ...partial, amount: lineAmount(partial.quantity, partial.unitPrice) };
}

/**
 * The standard invoice lines for a set of orders (one location's week).
 * Order of lines mirrors the Odoo invoices: newest day first, each order's
 * items together, then handling / PO Box lines, then the two summary lines.
 */
export function buildInvoiceLines(orders: BillableOrder[], fees: FeeSchedule): InvoiceLine[] {
  const sorted = [...orders].sort((a, b) => b.labelDate.localeCompare(a.labelDate) || a.contractNumber.localeCompare(b.contractNumber));
  const lines: InvoiceLine[] = [];

  for (const o of sorted) {
    const label = `${o.contractNumber} - ${formatUsDate(o.labelDate)}`;
    // The delivery address goes on the order's FIRST line only (2026-11-12, explicit request): Billing needs to see
    // which orders go to a PO Box, and repeating it on the Urn / QR lines would only add noise.
    const firstLabel = o.address ? `${label}\n${o.address}` : label;
    const items: Array<{ productLabel: string; unitPrice: number }> = [];
    if (!o.isUrnOnly) items.push({ productLabel: "Prepaid", unitPrice: fees.prepaid });
    items.push({ productLabel: "Urn", unitPrice: fees.urn });
    if (o.category === "LEGACY") items.push({ productLabel: "QR code (Legacy)", unitPrice: fees.qr });
    items.forEach((item, i) => {
      lines.push(
        line({ kind: "ORDER_ITEM", description: i === 0 ? firstLabel : label, productLabel: item.productLabel, quantity: 1, unitPrice: item.unitPrice, orderId: o.orderId }),
      );
    });
  }

  for (const o of sorted) {
    if (!o.isUrnOnly) continue;
    lines.push(
      line({
        kind: "HANDLING",
        description: `Handling Fee - Smarts\n${o.contractNumber} - ${formatUsDate(o.labelDate)}`,
        productLabel: "Handling",
        quantity: 1,
        unitPrice: fees.handling,
        orderId: o.orderId,
      }),
    );
  }

  for (const o of sorted) {
    if (!o.isPoBox) continue;
    lines.push(
      line({ kind: "PO_BOX", description: `PO Box Address Fee ${o.contractNumber}`, productLabel: "PO Box", quantity: 1, unitPrice: fees.poBox, orderId: o.orderId }),
    );
  }

  if (sorted.length > 0) {
    lines.push(line({ kind: "SHIPPING", description: "Shipping Fee", productLabel: "Shipping", quantity: sorted.length, unitPrice: fees.shipping, orderId: null }));
  }
  const combined = sorted.filter((o) => o.isCombined).length;
  if (combined > 0) {
    lines.push(
      line({ kind: "COMBINED_DISCOUNT", description: "Combined Shipments Discount", productLabel: "Discount", quantity: combined, unitPrice: -fees.combinedDiscount, orderId: null }),
    );
  }
  return lines;
}

/** Presets the editor offers for manual lines (the charges that aren't automatic). */
export function manualPresets(fees: FeeSchedule): Array<{ key: string; label: string; description: string; unitPrice: number; kind: LineKind }> {
  return [
    { key: "shipping", label: "Shipping Fee", description: "Shipping Fee", unitPrice: fees.shipping, kind: "SHIPPING" },
    { key: "combined-discount", label: "Combined Shipments Discount", description: "Combined Shipments Discount", unitPrice: -fees.combinedDiscount, kind: "COMBINED_DISCOUNT" },
    { key: "handling", label: "Handling Fee - Smarts", description: "Handling Fee - Smarts", unitPrice: fees.handling, kind: "HANDLING" },
    { key: "po-box", label: "PO Box Address Fee", description: "PO Box Address Fee", unitPrice: fees.poBox, kind: "PO_BOX" },
    { key: "book-shipping", label: "Shipping Fee - Book Only", description: "Shipping Fee - Book Only", unitPrice: fees.bookShipping, kind: "MANUAL" },
    { key: "address-correction", label: "Address Correction Fee", description: "Address Correction Fee", unitPrice: fees.addressCorrection, kind: "MANUAL" },
    { key: "return-shipping", label: "Shipping Fee (return label)", description: "Shipping Fee - return label", unitPrice: fees.shipping, kind: "MANUAL" },
    { key: "return-handling", label: "Handling Fee (return label)", description: "Handling Fee - Smarts - return label", unitPrice: fees.returnHandling, kind: "MANUAL" },
    { key: "urn", label: "Urn", description: "Smart Order", unitPrice: fees.urn, kind: "MANUAL" },
    { key: "prepaid", label: "Prepaid", description: "Smart Order", unitPrice: fees.prepaid, kind: "MANUAL" },
    { key: "qr", label: "QR code (Legacy)", description: "Smart Order", unitPrice: fees.qr, kind: "MANUAL" },
  ];
}

const MAX_LINES = 600;
const MAX_DESCRIPTION = 300;

/**
 * Validates lines sent by the editor. Amounts are always recomputed here —
 * the client's `amount` is ignored — so a tampered or stale total can't be saved.
 */
export function normalizeLines(input: unknown): { ok: true; lines: InvoiceLine[] } | { ok: false; message: string } {
  if (!Array.isArray(input)) return { ok: false, message: "lines must be an array." };
  if (input.length > MAX_LINES) return { ok: false, message: `An invoice can have at most ${MAX_LINES} lines.` };
  const lines: InvoiceLine[] = [];
  for (const [i, raw] of input.entries()) {
    const r = raw as Record<string, unknown> | null;
    const description = typeof r?.description === "string" ? r.description.trim() : "";
    const quantity = Number(r?.quantity);
    const unitPrice = Number(r?.unitPrice);
    const kind = LINE_KINDS.includes(r?.kind as LineKind) ? (r?.kind as LineKind) : "MANUAL";
    if (!description) return { ok: false, message: `Line ${i + 1}: description is required.` };
    if (description.length > MAX_DESCRIPTION) return { ok: false, message: `Line ${i + 1}: description is too long.` };
    if (!Number.isFinite(quantity) || quantity === 0 || Math.abs(quantity) > 100000) return { ok: false, message: `Line ${i + 1}: quantity must be a non-zero number.` };
    if (!Number.isFinite(unitPrice) || Math.abs(unitPrice) > 1_000_000) return { ok: false, message: `Line ${i + 1}: unit price must be a number.` };
    const productLabel = typeof r?.productLabel === "string" && r.productLabel.trim() ? r.productLabel.trim().slice(0, 60) : null;
    const orderId = typeof r?.orderId === "string" && r.orderId ? r.orderId : null;
    lines.push({ kind, description, productLabel, quantity: round2(quantity), unitPrice: round2(unitPrice), amount: lineAmount(round2(quantity), round2(unitPrice)), orderId });
  }
  return { ok: true, lines };
}

/**
 * The message when a draft can't be issued because some of its orders are already marked
 * Invoice = Yes — invoiced in Odoo (the sync sets the flag) or by staff — after the draft was
 * made. Issuing it would bill them a second time.
 */
export function staleDraftMessage(contractNumbers: string[]): string {
  const unique = [...new Set(contractNumbers)].sort();
  const shown = unique.slice(0, 5).join(", ") + (unique.length > 5 ? `, … (+${unique.length - 5} more)` : "");
  return `${unique.length} order(s) on this draft are already marked Invoice = Yes (invoiced in Odoo or elsewhere): ${shown}. Rebuild the draft to take them off (or discard it if nothing is left to bill). If one of them still has to be billed, clear its Invoice on the Shipped tab first.`;
}
