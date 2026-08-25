import { describe, it, expect } from "vitest";
import * as XLSX from "xlsx";
import { parseMasterlistWorkbook } from "./masterlistImport";

const FOR_SHIPPING_HEADER = [
  "Bill To - Name",
  "Order Date",
  "Expected Ship Date",
  "Days before shipping",
  "For shipping today?",
  "Order Status",
  "Order Number",
  "Ship To Address 1",
  "Ship To City",
  "Ship To State",
  "Ship To Country",
  "Ship To - Name",
  "ZIP Code",
  "Phone Number",
  "Remarks",
];

const REMOVED_CANCELLED_HEADER = FOR_SHIPPING_HEADER; // identical real shape

const SHIPPED_HEADER = [
  "Bill To - Name",
  "Order Date",
  "Processed Date (Shipping)",
  "Order Number",
  "Ship To Address 1",
  "Ship To City",
  "Ship To State",
  "Ship To Country",
  "Ship To - Name",
  "Invoiced?",
  "Combined/Individual",
  "Remarks",
  "Tracking Number",
  "Status",
];

function buildWorkbookBuffer(sheets: { name: string; rows: unknown[][] }[]): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  for (const s of sheets) {
    const sheet = XLSX.utils.aoa_to_sheet(s.rows);
    XLSX.utils.book_append_sheet(wb, sheet, s.name);
  }
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

interface BuildOptions {
  forShippingRows?: unknown[][];
  shippedRows?: unknown[][];
  removedCancelledRows?: unknown[][];
}

function buildMasterlist(opts: BuildOptions): ArrayBuffer {
  return buildWorkbookBuffer([
    {
      name: "For_Shipping",
      rows: [["Date Today", "8/26/2026", "", "", "", "Total", "1"], [], FOR_SHIPPING_HEADER, ...(opts.forShippingRows ?? [])],
    },
    { name: "Shipped", rows: [SHIPPED_HEADER, ...(opts.shippedRows ?? [])] },
    {
      name: "RemovedCancelled",
      rows: [REMOVED_CANCELLED_HEADER, ...(opts.removedCancelledRows ?? [])],
    },
  ]);
}

describe("parseMasterlistWorkbook", () => {
  it("maps a plain For_Shipping row with no Legacy_ prefix to category SMART", () => {
    const buf = buildMasterlist({
      forShippingRows: [
        ["Marsha A Rand", "8/10/2026", "8/11/2026", "-13", "Yes", "Awaiting Shipment", 8302000152428, "1476 E Basalt Dr", "Green Valley", "AZ", "US", "Marsha A Rand", 85614, "520-555-0100", ""],
      ],
    });
    const result = parseMasterlistWorkbook(buf);
    expect(result.rows).toHaveLength(1);
    const row = result.rows[0]!;
    expect(row.contractNumber).toBe("8302000152428");
    expect(row.order.category).toBe("SMART");
    expect(row.order.order_status).toBe("READY_TO_SHIP");
    expect(row.order.purchaser_name).toBe("Marsha A Rand");
    expect(row.order.zip).toBe("85614");
  });

  it("strips the Legacy_ prefix and sets category LEGACY", () => {
    const buf = buildMasterlist({
      forShippingRows: [
        ["Legacy_James F Keuer", "8/10/2026", "8/28/2026", "4", "Not Yet", "Hold", "8473000152400", "1 Main St", "Austin", "TX", "US", "Legacy_James F Keuer", "78701", "", ""],
      ],
    });
    const result = parseMasterlistWorkbook(buf);
    const row = result.rows[0]!;
    expect(row.order.category).toBe("LEGACY");
    expect(row.order.order_status).toBe("ON_HOLD");
    expect(row.order.purchaser_name).toBe("James F Keuer");
    expect(row.order.shipping_recipient_name).toBe("James F Keuer");
  });

  it("reads order_status from the row's own Status column, not from which sheet it came from", () => {
    // RemovedCancelled despite the sheet's name is NOT purely cancelled
    // rows in the real file — most of its rows are actually still
    // "Awaiting Shipment". This must not be blindly mapped to CANCELED.
    const buf = buildMasterlist({
      removedCancelledRows: [
        ["Jane Doe", "8/1/2026", "8/5/2026", "0", "Yes", "Awaiting Shipment", "8100000000001", "1 Elm St", "Reno", "NV", "US", "Jane Doe", "89501", "", ""],
        ["John Smith", "8/1/2026", "8/5/2026", "0", "No", "Cancelled", "8100000000002", "2 Elm St", "Reno", "NV", "US", "John Smith", "89501", "", "Cancelled by family"],
      ],
    });
    const result = parseMasterlistWorkbook(buf);
    const notCancelled = result.rows.find((r) => r.contractNumber === "8100000000001")!;
    const cancelled = result.rows.find((r) => r.contractNumber === "8100000000002")!;
    expect(notCancelled.order.order_status).toBe("READY_TO_SHIP");
    expect(cancelled.order.order_status).toBe("CANCELED");
  });

  it("maps a Shipped row with a real tracking number and delivered status", () => {
    const buf = buildMasterlist({
      shippedRows: [
        ["Anne Rucker", "9/24/2024", "10/17/2024", "8505000111102", "934 Main St", "Paso Robles", "CA", "US", "Anne Rucker", "Yes", "Individual", "", "9400111899223197428490", "delivered"],
      ],
    });
    const result = parseMasterlistWorkbook(buf);
    const row = result.rows[0]!;
    expect(row.order.order_status).toBe("DELIVERED");
    expect(row.order.invoice_sent).toBe("YES");
    expect(row.shipment).not.toBeNull();
    expect(row.shipment!.tracking_number).toBe("9400111899223197428490");
    expect(row.shipment!.normalized_status).toBe("DELIVERED");
  });

  it("leaves order_status HISTORICAL_UNRECONCILED and shipment null for a Shipped row with no tracking number", () => {
    const buf = buildMasterlist({
      shippedRows: [["Bob Lee", "7/1/2022", "7/20/2022", "8100000000003", "3 Oak St", "Orlando", "FL", "US", "Bob Lee", "Yes", "", "", "", ""]],
    });
    const result = parseMasterlistWorkbook(buf);
    const row = result.rows[0]!;
    expect(row.order.order_status).toBe("HISTORICAL_UNRECONCILED");
    expect(row.shipment).toBeNull();
  });

  it("reconstructs a numeric Order Number cell without scientific notation", () => {
    const buf = buildMasterlist({
      forShippingRows: [["Test Person", "8/1/2026", "8/2/2026", "1", "Yes", "Awaiting Shipment", 8505000111102, "1 Test St", "Testville", "TX", "US", "Test Person", 77000, "", ""]],
    });
    const result = parseMasterlistWorkbook(buf);
    expect(result.rows[0]!.contractNumber).toBe("8505000111102");
  });

  it("pads a numeric ZIP cell that lost a leading zero", () => {
    const buf = buildMasterlist({
      forShippingRows: [["Test Person", "8/1/2026", "8/2/2026", "1", "Yes", "Awaiting Shipment", "8100000000009", "1 Main St", "Boston", "MA", "US", "Test Person", 1950, "", ""]],
    });
    const result = parseMasterlistWorkbook(buf);
    expect(result.rows[0]!.order.zip).toBe("01950");
  });

  it("keeps only the higher-priority sheet's copy when the same Order Number appears in more than one sheet", () => {
    const buf = buildMasterlist({
      forShippingRows: [["Dup Person", "8/1/2026", "8/2/2026", "1", "Yes", "Awaiting Shipment", "8100000000010", "1 Main St", "Austin", "TX", "US", "Dup Person", "78701", "", ""]],
      shippedRows: [["Dup Person", "8/1/2026", "8/2/2026", "8100000000010", "1 Main St", "Austin", "TX", "US", "Dup Person", "Yes", "", "", "9400100000000000000000", "delivered"]],
    });
    const result = parseMasterlistWorkbook(buf);
    const matches = result.rows.filter((r) => r.contractNumber === "8100000000010");
    expect(matches).toHaveLength(1);
    expect(matches[0]!.sourceSheet).toBe("Shipped");
    expect(matches[0]!.order.order_status).toBe("DELIVERED");
    expect(result.droppedCrossSheetDuplicates).toBe(1);
  });
});
