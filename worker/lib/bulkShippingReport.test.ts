import { describe, it, expect } from "vitest";
import { buildBulkShippingRows, BULK_SHIPPING_HEADERS, type ProductLine } from "./bulkShippingReport";
import type { Order } from "../db/types";

// Mirrors the real smart_charges seed rows (migration 0007) that the
// generator now reads at runtime — kept as fixtures here so these tests
// stay pure/fast (no DB) while still verifying the same real values.
const SMART_LINES: ProductLine[] = [
  { sku: "10001", name: "PREPAID(SMARTS)", quantity: 1, unitPrice: 6.26 },
  { sku: "18570", name: "Scheme of Smart USA URN", quantity: 1, unitPrice: 45.15 },
];
const LEGACY_LINES: ProductLine[] = [...SMART_LINES, { sku: "75469", name: "Smarts Legacy Link QR CODE", quantity: 1, unitPrice: 3 }];

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: "ord_1",
    contract_number: "8476000152840",
    sale_date: "2026-08-18",
    sale_entry_date: "2026-08-19",
    purchaser_name: "Wibbert, Dean W",
    primary_street_address: "1193 Marion Rd",
    secondary_address: null,
    city: "Marion",
    state_raw: "TX",
    state: "TX",
    zip: "78124",
    primary_phone_raw: "210-275-9710",
    primary_phone_normalized: "2102759710",
    email_raw: null,
    email_normalized: null,
    beneficiary_name: null,
    beneficiary_last_name: null,
    beneficiary_first_name: null,
    beneficiary_middle_name: null,
    beneficiary_prefix: null,
    sales_type_cd: null,
    sales_status_cd: null,
    sales_need_type_cd: null,
    special_comments: null,
    shipping_recipient_name: "Dean W Wibbert",
    shipping_recipient_source: "PURCHASER",
    hold_rule_id: null,
    hold_days_applied: 0,
    hold_override_days: null,
    hold_override_reason: null,
    hold_override_by: null,
    hold_override_at: null,
    eligible_ship_at: "2026-08-19T05:00:00.000Z",
    queue_entered_at: "2026-08-19T05:00:00.000Z",
    order_status: "BATCHED",
    import_mode: "OPERATIONAL",
    source_import_batch_id: "batch_1",
    source_row_number: 1,
    raw_source_row: "{}",
    invoice_sent: null,
    category: "LEGACY",
    active_shipping_batch_id: "sb_1",
    deleted_at: null,
    deleted_by: null,
    deleted_reason: null,
    soft_delete_kind: null,
    pending_hold_rule_state: null,
    combined_override: null,
    address_edited_at: null,
    recipient_name_edited_at: null,
    ship_date_changed_at: null,
    ship_date_previous: null,
    created_at: "2026-08-19T00:00:00.000Z",
    updated_at: "2026-08-19T00:00:00.000Z",
    ...overrides,
  };
}

describe("buildBulkShippingRows", () => {
  it("matches the real observed header exactly", () => {
    expect(BULK_SHIPPING_HEADERS).toEqual([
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
    ]);
  });

  it("produces a Legacy row matching the real sample exactly, plus its 3 product lines", () => {
    const rows = buildBulkShippingRows([makeOrder()], "2026-08-19", "LEGACY", LEGACY_LINES);
    // header + 1 master row + 2 extra item rows (3 product lines total for Legacy)
    expect(rows).toHaveLength(1 + 1 + 2);

    const master = rows[1] as unknown[];
    expect(master[0]).toBe("8476000152840"); // Order Number, as a STRING (never a number - avoids the E-notation bug)
    expect(master[1]).toBe("Smart Cremation 8476"); // Customer Name
    expect(master[2]).toBe("smartcontractservice@smartcremation.com");
    expect(master[3]).toBe(""); // Customer Reference
    expect(master[4]).toBe("8/19/2026"); // Scheduled Delivery Date
    expect(master[5]).toBe("Smart Cremation 8476"); // Invoice Address/Name
    expect(master[6]).toBe("1900 Saint James PL STE 300");
    expect(master[10]).toBe("Texas"); // Invoice Address/State (full name, not "TX")
    expect(master[13]).toBe("Legacy_Dean W Wibbert"); // Delivery Address/Name
    expect(master[14]).toBe("1193 Marion Rd");
    expect(master[15]).toBe("Legacy Link"); // Delivery Address/Street2
    expect(master[18]).toBe("Texas"); // Delivery Address/State (full name, not "TX")
    expect(master[21]).toBe("10001"); // first product line
    expect(master[24]).toBe(6.26);

    const line2 = rows[2] as unknown[];
    expect(line2[21]).toBe("18570");
    expect(line2[24]).toBe(45.15);
    expect(line2[0]).toBe(""); // all order-level fields blank on item-only rows

    const line3 = rows[3] as unknown[];
    expect(line3[21]).toBe("75469");
    expect(line3[22]).toBe("Smarts Legacy Link QR CODE");
    expect(line3[24]).toBe(3);
  });

  it("produces a Smart row with no Legacy_ prefix, no Legacy Link, and only 2 product lines", () => {
    const rows = buildBulkShippingRows([makeOrder({ category: "SMART" })], "2026-08-19", "SMART", SMART_LINES);
    expect(rows).toHaveLength(1 + 1 + 1); // header + master + 1 extra item row (2 lines total)

    const master = rows[1] as unknown[];
    expect(master[13]).toBe("Dean W Wibbert"); // no "Legacy_" prefix
    expect(master[15]).toBe(""); // no "Legacy Link" in Street2
  });

  it("reformats a real 'Last, First Middle' recipient name to 'First Middle Last' on the Delivery Address/Name field, Legacy_ applied after reordering (2026-09-11)", () => {
    const rows = buildBulkShippingRows(
      [makeOrder({ category: "LEGACY", shipping_recipient_name: "LeBlanc, Donald Joseph, , Jr." })],
      "2026-08-19",
      "LEGACY",
      LEGACY_LINES,
    );
    const master = rows[1] as unknown[];
    expect(master[13]).toBe("Legacy_Donald Joseph LeBlanc Jr.");
  });

  it("leaves a comma-free recipient name (beneficiary-sourced or Masterlist-backfilled) unchanged, since it's already first-name-first", () => {
    const rows = buildBulkShippingRows(
      [makeOrder({ category: "SMART", shipping_recipient_name: "Angela Hooben" })],
      "2026-08-19",
      "SMART",
      SMART_LINES,
    );
    const master = rows[1] as unknown[];
    expect(master[13]).toBe("Angela Hooben");
  });

  it("applies formula-injection sanitization to delivery fields", () => {
    const rows = buildBulkShippingRows(
      [makeOrder({ category: "SMART", shipping_recipient_name: "=cmd|'/c calc'!A1", primary_street_address: "+1 Evil St" })],
      "2026-08-19",
      "SMART",
      SMART_LINES,
    );
    const master = rows[1] as unknown[];
    expect(master[13]).toBe("'=cmd|'/c calc'!A1");
    expect(master[14]).toBe("'+1 Evil St");
  });
});
