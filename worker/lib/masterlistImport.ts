import * as XLSX from "xlsx";
import { parseCetDate } from "./cetParser";
import { normalizeEasyPostStatus } from "./shipmentStatus";
import type { NewOrder, OrderCategory, OrderStatus, NormalizedShipmentStatus } from "../db/types";

/**
 * Backfill importer for the user's own real internal tracking workbook
 * ("Smart Shipment Masterlist.xlsx") — a fundamentally different source
 * shape than the real CET files worker/lib/cetParser.ts handles. That
 * file is raw sale-entry source data with one category per file; this one
 * is a downstream status *export* with no beneficiary breakdown, no sales
 * codes, and category baked into the name text as a literal "Legacy_"
 * prefix, mixed row-by-row (confirmed against the real file — see
 * CLAUDE.md's "Investigated: importing the real Masterlist.xlsx" note).
 * Deliberately a separate module/route rather than extending cetParser.ts,
 * since almost nothing is actually shared beyond the workbook library and
 * the date-parsing helper.
 */

export class MasterlistFileError extends Error {
  code: "UNSAFE_FILE" | "MISSING_SHEET" | "SHEET_SHAPE_MISMATCH";
  constructor(code: MasterlistFileError["code"], message: string) {
    super(message);
    this.code = code;
    this.name = "MasterlistFileError";
  }
}

const SOURCE_SHEETS = ["For_Shipping", "Shipped", "RemovedCancelled"] as const;
export type SourceSheet = (typeof SOURCE_SHEETS)[number];

// Priority for cross-sheet dedup when the same Order Number appears in
// more than one sheet — a resolved/historical record is more informative
// than "still active", so it wins.
const SHEET_PRIORITY: Record<SourceSheet, number> = { Shipped: 0, RemovedCancelled: 1, For_Shipping: 2 };

export interface MappedShipment {
  tracking_number: string;
  normalized_status: NormalizedShipmentStatus;
  label_created_at: string | null;
}

export interface MappedRow {
  sourceSheet: SourceSheet;
  sourceRowNumber: number;
  contractNumber: string;
  order: Omit<NewOrder, "id" | "source_import_batch_id" | "created_at" | "updated_at" | "contract_number" | "source_row_number" | "raw_source_row">;
  shipment: MappedShipment | null;
  rawSourceRow: Record<string, string>;
}

function buildRawSourceRow(header: string[], row: unknown[]): Record<string, string> {
  const out: Record<string, string> = {};
  header.forEach((h, i) => {
    if (h) out[h] = cellToString(row[i]);
  });
  return out;
}

export interface MasterlistParseResult {
  rows: MappedRow[];
  sheetCounts: Record<SourceSheet, number>;
  droppedCrossSheetDuplicates: number;
  warnings: string[];
}

/** "Legacy_James F Keuer" -> { name: "James F Keuer", isLegacy: true }. Case-sensitive, matching the prefix's one real convention everywhere else in this app. */
function stripLegacyPrefix(raw: string): { name: string; isLegacy: boolean } {
  const trimmed = raw.trim();
  if (trimmed.startsWith("Legacy_")) return { name: trimmed.slice("Legacy_".length).trim(), isLegacy: true };
  return { name: trimmed, isLegacy: false };
}

/** Raw cell -> trimmed string. Numbers are stringified without the caller needing to know the cell's original type (dates/order numbers get their own dedicated helpers below). */
function cellToString(v: unknown): string {
  if (v === undefined || v === null) return "";
  return String(v).trim();
}

/** Order Number must never go through JS's default number->string stringification (scientific notation for anything >= 1e12) — round to the nearest integer and print in full, exactly like bulkShippingReport.ts already does for the generated reports. */
function cellToContractNumber(v: unknown): string {
  if (typeof v === "number") return Math.round(v).toString();
  return cellToString(v);
}

/** Same reasoning as Contract Number, plus restoring a leading zero a numeric cell would have dropped (e.g. New England ZIPs). */
function cellToZip(v: unknown): string {
  if (typeof v === "number") return Math.round(v).toString().padStart(5, "0");
  return cellToString(v);
}

function toEligibleShipAtInstant(dateKey: string | null): string {
  if (!dateKey) return new Date().toISOString();
  return new Date(`${dateKey}T00:00:00.000Z`).toISOString();
}

function mapForShippingStatus(raw: string): OrderStatus | null {
  const s = raw.trim().toLowerCase();
  if (s === "hold" || s === "on hold") return "ON_HOLD";
  if (s === "awaiting shipment") return "READY_TO_SHIP";
  if (s === "cancelled" || s === "canceled") return "CANCELED";
  return null;
}

function mapShippedStatus(raw: string): { normalized: NormalizedShipmentStatus; orderStatus: OrderStatus } {
  const normalized = normalizeEasyPostStatus(raw.trim().toLowerCase() || null);
  const orderStatus: OrderStatus =
    normalized === "DELIVERED" || normalized === "RETURN_TO_SENDER" || normalized === "CANCELED"
      ? normalized
      : "HISTORICAL_UNRECONCILED";
  return { normalized, orderStatus };
}

interface CommonFields {
  billToNameRaw: string;
  shipToNameRaw: string;
  orderDateRaw: string;
  addressRaw: string;
  cityRaw: string;
  stateRaw: string;
  zipRaw: string;
  phoneRaw: string;
  remarksRaw: string;
}

function buildCommonOrderFields(f: CommonFields) {
  const bill = stripLegacyPrefix(f.billToNameRaw);
  const ship = stripLegacyPrefix(f.shipToNameRaw);
  const category: OrderCategory = bill.isLegacy || ship.isLegacy ? "LEGACY" : "SMART";
  const saleDate = parseCetDate(f.orderDateRaw);
  const stateUpper = f.stateRaw.trim().toUpperCase();

  return {
    category,
    purchaser_name: bill.name || null,
    shipping_recipient_name: ship.name || bill.name || "Unknown",
    shipping_recipient_source: "MANUAL" as const,
    sale_date: saleDate,
    // Not present in this source at all — Order Date is the closest real
    // proxy available, and sale_entry_date is NOT NULL at the DB layer.
    sale_entry_date: saleDate ?? new Date().toISOString().slice(0, 10),
    primary_street_address: f.addressRaw || null,
    secondary_address: null,
    city: f.cityRaw || null,
    state_raw: f.stateRaw || null,
    state: stateUpper,
    zip: f.zipRaw || null,
    primary_phone_raw: f.phoneRaw || null,
    primary_phone_normalized: f.phoneRaw ? f.phoneRaw.replace(/\D/g, "") : null,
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
    special_comments: f.remarksRaw || null,
    hold_rule_id: null,
    hold_days_applied: 0,
    hold_override_days: null,
    hold_override_reason: null,
    hold_override_by: null,
    hold_override_at: null,
    queue_entered_at: null,
    import_mode: "HISTORICAL_BACKFILL" as const,
    active_shipping_batch_id: null,
    invoice_sent: null as "YES" | "NO" | null,
  };
}

function findHeaderIndex(header: string[], normalizedTarget: string): number {
  return header.findIndex((h) => h.replace(/\s+/g, " ").trim() === normalizedTarget);
}

function readSheetGrid(workbook: XLSX.WorkBook, sheetName: string): unknown[][] {
  const sheet = workbook.Sheets[sheetName];
  if (!sheet) throw new MasterlistFileError("MISSING_SHEET", `Sheet "${sheetName}" not found in this workbook.`);
  return XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: "" });
}

function isBlankRow(row: unknown[]): boolean {
  return row.every((v) => cellToString(v) === "");
}

function mapForShippingLikeSheet(workbook: XLSX.WorkBook, sheetName: SourceSheet & ("For_Shipping" | "RemovedCancelled"), warnings: string[]): MappedRow[] {
  const grid = readSheetGrid(workbook, sheetName);
  // For_Shipping's real header sits at row index 2 (rows 0-1 are a "Date
  // Today / Total" summary line); RemovedCancelled's is at row index 0.
  // Detected by scanning for the row containing "Bill To - Name" rather
  // than hardcoding an index per sheet, so a slightly different export
  // layout doesn't silently misread every column.
  const headerRowIndex = grid.findIndex((row) => row.some((c) => cellToString(c) === "Bill To - Name"));
  if (headerRowIndex === -1) {
    throw new MasterlistFileError("SHEET_SHAPE_MISMATCH", `Could not find the header row in sheet "${sheetName}".`);
  }
  const header = grid[headerRowIndex]!.map((h) => cellToString(h));
  const idx = {
    billTo: findHeaderIndex(header, "Bill To - Name"),
    orderDate: findHeaderIndex(header, "Order Date"),
    status: findHeaderIndex(header, "Order Status"),
    orderNumber: findHeaderIndex(header, "Order Number"),
    address: findHeaderIndex(header, "Ship To Address 1"),
    city: findHeaderIndex(header, "Ship To City"),
    state: findHeaderIndex(header, "Ship To State"),
    shipTo: findHeaderIndex(header, "Ship To - Name"),
    zip: findHeaderIndex(header, "ZIP Code"),
    phone: findHeaderIndex(header, "Phone Number"),
    remarks: findHeaderIndex(header, "Remarks"),
    expectedShip: findHeaderIndex(header, "Expected Ship Date") !== -1 ? findHeaderIndex(header, "Expected Ship Date") : findHeaderIndex(header, "Expected Shipped Date"),
  };
  if (idx.orderNumber === -1 || idx.status === -1) {
    throw new MasterlistFileError("SHEET_SHAPE_MISMATCH", `Sheet "${sheetName}" is missing an Order Number or Order Status column.`);
  }

  const rows: MappedRow[] = [];
  for (let r = headerRowIndex + 1; r < grid.length; r++) {
    const row = grid[r]!;
    if (isBlankRow(row)) continue;

    const contractNumber = cellToContractNumber(row[idx.orderNumber]);
    if (!contractNumber) {
      warnings.push(`${sheetName} row ${r + 1}: skipped — no Order Number.`);
      continue;
    }

    const statusRaw = cellToString(row[idx.status]);
    const orderStatus = mapForShippingStatus(statusRaw);
    if (!orderStatus) {
      warnings.push(`${sheetName} row ${r + 1} (Order ${contractNumber}): unrecognized status "${statusRaw}", defaulted to HISTORICAL_UNRECONCILED.`);
    }

    const common = buildCommonOrderFields({
      billToNameRaw: cellToString(row[idx.billTo]),
      shipToNameRaw: cellToString(row[idx.shipTo]),
      orderDateRaw: cellToString(row[idx.orderDate]),
      addressRaw: cellToString(row[idx.address]),
      cityRaw: cellToString(row[idx.city]),
      stateRaw: cellToString(row[idx.state]),
      zipRaw: cellToZip(row[idx.zip]),
      phoneRaw: cellToString(row[idx.phone]),
      remarksRaw: cellToString(row[idx.remarks]),
    });

    const expectedShipDate = idx.expectedShip !== -1 ? parseCetDate(cellToString(row[idx.expectedShip])) : null;

    rows.push({
      sourceSheet: sheetName,
      sourceRowNumber: r + 1,
      contractNumber,
      order: {
        ...common,
        order_status: orderStatus ?? "HISTORICAL_UNRECONCILED",
        eligible_ship_at: toEligibleShipAtInstant(expectedShipDate ?? common.sale_date),
      },
      shipment: null,
      rawSourceRow: buildRawSourceRow(header, row),
    });
  }
  return rows;
}

function mapShippedSheet(workbook: XLSX.WorkBook, warnings: string[]): MappedRow[] {
  const grid = readSheetGrid(workbook, "Shipped");
  const headerRowIndex = grid.findIndex((row) => row.some((c) => cellToString(c) === "Bill To - Name"));
  if (headerRowIndex === -1) {
    throw new MasterlistFileError("SHEET_SHAPE_MISMATCH", 'Could not find the header row in sheet "Shipped".');
  }
  const header = grid[headerRowIndex]!.map((h) => cellToString(h));
  const idx = {
    billTo: findHeaderIndex(header, "Bill To - Name"),
    orderDate: findHeaderIndex(header, "Order Date"),
    processedDate: findHeaderIndex(header, "Processed Date (Shipping)"),
    orderNumber: findHeaderIndex(header, "Order Number"),
    address: findHeaderIndex(header, "Ship To Address 1"),
    city: findHeaderIndex(header, "Ship To City"),
    state: findHeaderIndex(header, "Ship To State"),
    shipTo: findHeaderIndex(header, "Ship To - Name"),
    invoiced: findHeaderIndex(header, "Invoiced?"),
    remarks: findHeaderIndex(header, "Remarks"),
    trackingNumber: findHeaderIndex(header, "Tracking Number"),
    status: findHeaderIndex(header, "Status"),
  };
  if (idx.orderNumber === -1) {
    throw new MasterlistFileError("SHEET_SHAPE_MISMATCH", 'Sheet "Shipped" is missing an Order Number column.');
  }

  const rows: MappedRow[] = [];
  for (let r = headerRowIndex + 1; r < grid.length; r++) {
    const row = grid[r]!;
    if (isBlankRow(row)) continue;

    const contractNumber = cellToContractNumber(row[idx.orderNumber]);
    if (!contractNumber) continue; // Shipped has genuine fully-blank trailing rows beyond the real data extent

    const common = buildCommonOrderFields({
      billToNameRaw: cellToString(row[idx.billTo]),
      shipToNameRaw: cellToString(row[idx.shipTo]),
      orderDateRaw: cellToString(row[idx.orderDate]),
      addressRaw: cellToString(row[idx.address]),
      cityRaw: cellToString(row[idx.city]),
      stateRaw: cellToString(row[idx.state]),
      zipRaw: "",
      phoneRaw: "",
      remarksRaw: cellToString(row[idx.remarks]),
    });

    const trackingNumber = idx.trackingNumber !== -1 ? cellToString(row[idx.trackingNumber]) : "";
    const statusRaw = idx.status !== -1 ? cellToString(row[idx.status]) : "";
    const { normalized, orderStatus } = mapShippedStatus(statusRaw);
    const processedDate = idx.processedDate !== -1 ? parseCetDate(cellToString(row[idx.processedDate])) : null;
    const invoicedRaw = idx.invoiced !== -1 ? cellToString(row[idx.invoiced]).toLowerCase() : "";

    rows.push({
      sourceSheet: "Shipped",
      sourceRowNumber: r + 1,
      contractNumber,
      order: {
        ...common,
        order_status: trackingNumber ? orderStatus : "HISTORICAL_UNRECONCILED",
        eligible_ship_at: toEligibleShipAtInstant(processedDate ?? common.sale_date),
        invoice_sent: invoicedRaw === "yes" ? "YES" : invoicedRaw === "no" ? "NO" : null,
      },
      shipment: trackingNumber
        ? { tracking_number: trackingNumber, normalized_status: normalized, label_created_at: processedDate ? toEligibleShipAtInstant(processedDate) : null }
        : null,
      rawSourceRow: buildRawSourceRow(header, row),
    });
  }
  if (rows.length === 0) warnings.push('Sheet "Shipped": no rows with a real Order Number were found.');
  return rows;
}

export function parseMasterlistWorkbook(buffer: ArrayBuffer): MasterlistParseResult {
  let workbook: XLSX.WorkBook;
  try {
    // `sheets` restricts parsing to just the 3 target sheets — the real file
    // has 29 total, most of them large duplicate/unrelated sheets, so this
    // avoids paying SheetJS parse/memory cost for the 26 we never read.
    workbook = XLSX.read(buffer, { type: "array", cellDates: false, sheets: [...SOURCE_SHEETS] });
  } catch {
    throw new MasterlistFileError("UNSAFE_FILE", "Could not read the file. It may be corrupted or password-protected.");
  }

  const warnings: string[] = [];
  const bySheet: Record<SourceSheet, MappedRow[]> = {
    For_Shipping: mapForShippingLikeSheet(workbook, "For_Shipping", warnings),
    Shipped: mapShippedSheet(workbook, warnings),
    RemovedCancelled: mapForShippingLikeSheet(workbook, "RemovedCancelled", warnings),
  };

  const sheetCounts: Record<SourceSheet, number> = {
    For_Shipping: bySheet.For_Shipping.length,
    Shipped: bySheet.Shipped.length,
    RemovedCancelled: bySheet.RemovedCancelled.length,
  };

  // Cross-sheet dedup: same Order Number appearing in more than one target
  // sheet keeps only the highest-priority (most-resolved) copy.
  const bestBySourceRow = new Map<string, MappedRow>();
  for (const sheetName of SOURCE_SHEETS) {
    for (const row of bySheet[sheetName]) {
      const existing = bestBySourceRow.get(row.contractNumber);
      if (!existing || SHEET_PRIORITY[row.sourceSheet] < SHEET_PRIORITY[existing.sourceSheet]) {
        bestBySourceRow.set(row.contractNumber, row);
      }
    }
  }

  const totalBeforeDedup = sheetCounts.For_Shipping + sheetCounts.Shipped + sheetCounts.RemovedCancelled;
  const rows = [...bestBySourceRow.values()];
  const droppedCrossSheetDuplicates = totalBeforeDedup - rows.length;

  return { rows, sheetCounts, droppedCrossSheetDuplicates, warnings };
}
