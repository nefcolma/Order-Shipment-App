import * as XLSX from "xlsx";

// Spec §17: spreadsheet values beginning with =, +, -, @ must be escaped on
// export so they can't execute as formulas when the file is opened.
const FORMULA_TRIGGER_CHARS = new Set(["=", "+", "-", "@"]);

export function sanitizeCell(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value;
  const str = String(value);
  if (str.length > 0 && FORMULA_TRIGGER_CHARS.has(str[0] as string)) {
    return `'${str}`;
  }
  return str;
}

export interface ReportColumn<T> {
  header: string;
  value: (row: T) => unknown;
}

function toAoa<T>(columns: ReportColumn<T>[], rows: T[]): unknown[][] {
  const header = columns.map((col) => col.header);
  const dataRows = rows.map((row) => columns.map((col) => sanitizeCell(col.value(row))));
  return [header, ...dataRows];
}

export function buildWorkbookBuffer<T>(columns: ReportColumn<T>[], rows: T[], sheetName: string): ArrayBuffer {
  const sheet = XLSX.utils.aoa_to_sheet(toAoa(columns, rows));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet, sheetName.slice(0, 31)); // Excel sheet-name length limit
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

export function buildCsvBuffer<T>(columns: ReportColumn<T>[], rows: T[]): ArrayBuffer {
  const sheet = XLSX.utils.aoa_to_sheet(toAoa(columns, rows));
  const csv = XLSX.utils.sheet_to_csv(sheet);
  return new TextEncoder().encode(csv).buffer as ArrayBuffer;
}

/**
 * For reports that don't fit the one-row-per-record column-mapper shape
 * above (e.g. a master row followed by variable-length item rows) — the
 * caller is responsible for header + sanitization; this just serializes.
 *
 * Written as the older BIFF8 (.xls) format, not OOXML (.xlsx) — 2026-09-15,
 * explicit user requirement: Odoo (where these bulk-shipping files get
 * imported) can't read the newer format. SheetJS's own cell-type handling
 * (string vs number) is unaffected by the target `bookType` — only the
 * final container format changes — so this carries no risk to the
 * existing "Order Number stays a string, never a formatted number"
 * convention (`bulkShippingReport.ts`) or any other cell value.
 */
/** Several sheets in one BIFF8 (.xls) workbook — cells are written as given (callers sanitize). */
export function buildMultiSheetXls(sheets: { name: string; rows: unknown[][] }[]): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  for (const sheet of sheets) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheet.rows), sheet.name.slice(0, 31));
  return XLSX.write(wb, { type: "array", bookType: "biff8" }) as ArrayBuffer;
}

export function buildWorkbookBufferFromAoa(rows: unknown[][], sheetName: string): ArrayBuffer {
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet, sheetName.slice(0, 31));
  return XLSX.write(wb, { type: "array", bookType: "biff8" }) as ArrayBuffer;
}
