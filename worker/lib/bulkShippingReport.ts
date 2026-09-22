import type { Kysely } from "kysely";
import type { Database, Order, OrderCategory } from "../db/types";
import { sanitizeCell, buildWorkbookBufferFromAoa } from "./reportEngine";
import { formatBillToName } from "./nameParsing";

/**
 * Real bulk label-purchase upload format, reverse-engineered from actual
 * files the user provided (legacy-combined/individual, smart-combined/
 * individual — see CLAUDE.md). This is what the spec's "4 report
 * templates" actually meant; the earlier REPORT_1-4 placeholders in
 * reportTemplates.ts were a reasonable placeholder but not this.
 *
 * Only the 7 states this app supports (AZ/OR/TX/WA/CA/FL/NV) are mapped —
 * add more here if that scope ever expands.
 */
const STATE_FULL_NAME: Record<string, string> = {
  AZ: "Arizona",
  OR: "Oregon",
  TX: "Texas",
  WA: "Washington",
  CA: "California",
  FL: "Florida",
  NV: "Nevada",
};

// Company constants observed in every real sample row — these are the
// SENDER's own info (invoice/return address), not per-order data.
const COMPANY = {
  email: "smartcontractservice@smartcremation.com",
  street: "1900 Saint James PL STE 300",
  city: "Houston",
  zip: "77056",
  stateFullName: "Texas",
  country: "United States",
};

export interface ProductLine {
  sku: string;
  name: string;
  quantity: number;
  unitPrice: number;
}

// Per-shipment product/fee lines, read from the editable `smart_charges`
// table (Shipments Dashboard's "Smart Charges" tab) rather than hardcoded
// here — per explicit user instruction, so a price change there is
// reflected in these reports without a code change. Looked up by `code`
// (a stable internal key) rather than `label`, so renaming the
// human-facing label never breaks the lookup. Legacy orders get one extra
// line (the QR code) that Smart orders don't; quantity is always 1 for
// these lines (not something the user asked to make editable).
const SMART_LINE_CODES = ["SMART_LINE_1", "SMART_LINE_2"] as const;
const LEGACY_LINE_CODES = [...SMART_LINE_CODES, "LEGACY_LINE_3"] as const;

export async function getProductLinesForCategory(db: Kysely<Database>, category: OrderCategory): Promise<ProductLine[]> {
  const codes = category === "LEGACY" ? LEGACY_LINE_CODES : SMART_LINE_CODES;
  const rows = await db
    .selectFrom("smart_charges")
    .select(["sku", "label", "amount", "code"])
    .where("code", "in", [...codes])
    .execute();

  // Preserve the fixed SMART_LINE_1 -> SMART_LINE_2 -> LEGACY_LINE_3 order
  // regardless of the rows' sort_order in the editable table.
  const byCode = new Map(rows.map((r) => [r.code, r]));
  return codes
    .map((code) => byCode.get(code))
    .filter((r): r is NonNullable<typeof r> => r !== undefined)
    .map((r) => ({ sku: r.sku ?? "", name: r.label, quantity: 1, unitPrice: r.amount ?? 0 }));
}

export const BULK_SHIPPING_HEADERS = [
  "Order Number",
  "Customer Name",
  "Email",
  "Customer Reference",
  "Scheduled Delivery Date",
  "Invoice Address/Name",
  "Invoice Address/Street",
  "Invoice Address/Street2",
  "Invoice Address/City",
  "Invoice Address/Zip",
  "Invoice Address/State",
  "Invoice Address/Country",
  "Invoice Address/Phone",
  "Delivery Address/Name",
  "Delivery Address/Street",
  "Delivery Address/Street2",
  "Delivery Address/City",
  "Delivery Address/Zip",
  "Delivery Address/State",
  "Delivery Address/Country",
  "Delivery Address/Phone",
  "Product SKU",
  "Product Name",
  "Quantity",
  "Unit Price",
];

function formatUsDate(dateKey: string): string {
  const [y, m, d] = dateKey.split("-").map(Number) as [number, number, number];
  return `${m}/${d}/${y}`;
}

/**
 * "Smart Cremation " + first 4 digits of the Order Number/Contract Number
 * — observed identically on every real sample row, Legacy or Smart alike
 * (only the Delivery Address gets the Legacy_ treatment, not this field).
 */
function customerName(contractNumber: string): string {
  return `Smart Cremation ${contractNumber.slice(0, 4)}`;
}

export function buildBulkShippingRows(
  orders: Order[],
  businessDateKey: string,
  category: OrderCategory,
  productLines: ProductLine[],
): unknown[][] {
  const deliveryDate = formatUsDate(businessDateKey);
  const rows: unknown[][] = [BULK_SHIPPING_HEADERS];

  for (const order of orders) {
    const name = customerName(order.contract_number);
    // "First Middle Last[ Suffix]" — the real CET/database storage format
    // for shipping_recipient_name is "Last, First Middle[, Suffix]" when
    // it comes from the purchaser (the common case); reusing the exact
    // same reformatting already proven for the app's own "Bill To - Name"
    // column (2026-08-25) rather than a second implementation. A name with
    // no comma (a beneficiary-sourced or Masterlist-backfilled recipient)
    // is already effectively in first-name-first order and passes through
    // formatBillToName unchanged, by that function's own design.
    const formattedRecipientName = formatBillToName(order.shipping_recipient_name);
    const deliveryName = category === "LEGACY" ? `Legacy_${formattedRecipientName}` : formattedRecipientName;
    const stateFullName = STATE_FULL_NAME[order.state] ?? order.state;

    const [firstLine, ...restLines] = productLines;

    rows.push(
      [
        order.contract_number, // written as a plain string cell (not a formatted number) to preserve leading zeros / avoid E-notation
        name,
        COMPANY.email,
        "", // Customer Reference — blank in every observed sample
        deliveryDate,
        name,
        COMPANY.street,
        "",
        COMPANY.city,
        COMPANY.zip,
        COMPANY.stateFullName,
        COMPANY.country,
        "",
        deliveryName,
        order.primary_street_address ?? "",
        category === "LEGACY" ? "Legacy Link" : "",
        order.city ?? "",
        order.zip ?? "",
        stateFullName,
        "United States",
        order.primary_phone_raw ?? "",
        firstLine?.sku ?? "",
        firstLine?.name ?? "",
        firstLine?.quantity ?? "",
        firstLine?.unitPrice ?? "",
      ].map(sanitizeCell),
    );

    for (const line of restLines) {
      rows.push(
        [
          "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "",
          line.sku,
          line.name,
          line.quantity,
          line.unitPrice,
        ].map(sanitizeCell),
      );
    }
  }

  return rows;
}

export function buildBulkShippingWorkbookBuffer(
  orders: Order[],
  businessDateKey: string,
  category: OrderCategory,
  sheetName: string,
  productLines: ProductLine[],
): ArrayBuffer {
  const rows = buildBulkShippingRows(orders, businessDateKey, category, productLines);
  return buildWorkbookBufferFromAoa(rows, sheetName);
}
