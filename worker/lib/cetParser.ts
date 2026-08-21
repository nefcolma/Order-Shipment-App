import * as XLSX from "xlsx";

/**
 * Canonicalization strips ALL non-alphanumeric characters and lowercases, so
 * "Contract No.", "Beneficiary -Last Name" (real files, no space after the
 * hyphen), and "Beneficiary - Last Name" (spec doc, space after the hyphen)
 * all collapse to the same key. This is deliberate: real CET exports don't
 * match the spec doc's header text byte-for-byte (verified against actual
 * sample files), and a plain `.trim().toLowerCase()` comparison would still
 * miss that mismatch.
 */
function canon(header: string): string {
  return header.toLowerCase().replace(/[^a-z0-9]/g, "");
}

const FIELD_BY_CANONICAL_HEADER: Record<string, string> = {
  contractno: "contractNumber",
  saledate: "saleDate",
  purchasername: "purchaserName",
  primarystreetaddress: "primaryStreetAddress",
  secondaryaddress: "secondaryAddress",
  city: "city",
  state: "state",
  zip: "zip",
  primaryphoneno: "primaryPhone",
  emailaddress: "email",
  beneficiaryname: "beneficiaryName",
  beneficiarylastname: "beneficiaryLastName",
  beneficiaryfirstname: "beneficiaryFirstName",
  beneficiarymiddlename: "beneficiaryMiddleName",
  beneficiaryprefix: "beneficiaryPrefix",
  saleentry: "saleEntry",
  salestypecd: "salesTypeCd",
  salesstatuscd: "salesStatusCd",
  salesneedtypecd: "salesNeedTypeCd",
  specialcomments: "specialComments",
};

// Human-facing names for error messages / the column-mapping UI — distinct
// from the camelCase keys above, which are internal field identifiers, not
// something a person uploading a file should ever see.
const DISPLAY_NAME_BY_CANONICAL_HEADER: Record<string, string> = {
  contractno: "Contract No.",
  saledate: "Sale Date",
  purchasername: "Purchaser Name",
  primarystreetaddress: "Primary Street Address",
  secondaryaddress: "Secondary Address",
  city: "City",
  state: "State",
  zip: "Zip",
  primaryphoneno: "Primary Phone No.",
  emailaddress: "E-Mail Address",
  beneficiaryname: "Beneficiary Name",
  beneficiarylastname: "Beneficiary Last Name",
  beneficiaryfirstname: "Beneficiary First Name",
  beneficiarymiddlename: "Beneficiary Middle Name",
  beneficiaryprefix: "Beneficiary Prefix",
  saleentry: "Sale Entry",
  salestypecd: "Sales Type Cd",
  salesstatuscd: "Sales Status Cd",
  salesneedtypecd: "Sales Need Type Cd",
  specialcomments: "Special Comments",
};

// secondaryaddress is intentionally excluded — real operational CET exports
// omit it entirely (verified against actual sample files), and the spec
// marks it optional anyway.
const REQUIRED_HEADER_KEYS = [
  "contractno",
  "saleentry",
  "state",
  "zip",
  "primarystreetaddress",
] as const;

export type CetIssueCode = "UNSAFE_FILE" | "FILE_SCHEMA_MISMATCH";

export class CetFileError extends Error {
  code: CetIssueCode;
  constructor(code: CetIssueCode, message: string) {
    super(message);
    this.code = code;
    this.name = "CetFileError";
  }
}

export interface CetRow {
  rowNumber: number; // 1-indexed spreadsheet row, header is row 1
  contractNumber: string;
  saleDateRaw: string;
  saleDate: string | null;
  saleEntryRaw: string;
  saleEntryDate: string | null;
  purchaserName: string;
  primaryStreetAddress: string;
  secondaryAddress: string;
  city: string;
  stateRaw: string;
  state: string;
  zip: string;
  primaryPhoneRaw: string;
  primaryPhoneNormalized: string;
  emailRaw: string;
  emailNormalized: string;
  beneficiaryName: string;
  beneficiaryLastName: string;
  beneficiaryFirstName: string;
  beneficiaryMiddleName: string;
  beneficiaryPrefix: string;
  salesTypeCd: string;
  salesStatusCd: string;
  salesNeedTypeCd: string;
  specialComments: string;
  rawSourceRow: Record<string, string>;
}

export interface CetParseResult {
  rows: CetRow[];
  matchedHeaderKeys: string[];
}

function excelSerialToDateKey(serial: number): string | null {
  // Excel's 1900 date system: serial 0 = 1899-12-30. This simple formula is
  // exact for any date on/after 1900-03-01, which covers every realistic
  // CET date this app will ever see.
  const ms = Date.UTC(1899, 11, 30) + Math.round(serial) * 86_400_000;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function isValidYmd(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/**
 * Handles both text dates (real CET files store Sale Date/Sale Entry as
 * "M/D/YY" text, e.g. "5/7/26" -> 2026-05-07 — verified against actual
 * sample files) and numeric Excel serials, defensively, in case a future
 * export stores them differently.
 */
export function parseCetDate(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const serial = Number(trimmed);
    if (Number.isFinite(serial) && serial > 0) {
      const key = excelSerialToDateKey(serial);
      if (key) return key;
    }
  }

  const slashMatch = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (slashMatch) {
    const [, mStr, dStr, yStr] = slashMatch as unknown as [string, string, string, string];
    let year = Number(yStr);
    if (yStr.length === 2) year += 2000;
    const month = Number(mStr);
    const day = Number(dStr);
    return isValidYmd(year, month, day)
      ? `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
      : null;
  }

  const isoMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) {
    const [, yStr, mStr, dStr] = isoMatch as unknown as [string, string, string, string];
    return isValidYmd(Number(yStr), Number(mStr), Number(dStr)) ? trimmed : null;
  }

  return null;
}

/** A raw header string the user picked in the column-mapping UI, for one canonical field key (e.g. "primarystreetaddress" -> "Ship To Address 1"). */
export type ManualColumnMapping = Record<string, string>;

interface DetectedHeaders {
  headerRow: string[];
  grid: unknown[][];
  columnIndexByKey: Map<string, number>;
  duplicateKeys: Set<string>;
}

function readWorkbookGrid(buffer: ArrayBuffer): { headerRow: string[]; grid: unknown[][] } {
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(buffer, { type: "array", cellDates: false, raw: false });
  } catch {
    throw new CetFileError(
      "UNSAFE_FILE",
      "Could not read the file. It may be corrupted, password-protected, or not a valid spreadsheet.",
    );
  }

  const sheetName = workbook.SheetNames[0];
  if (!sheetName) throw new CetFileError("FILE_SCHEMA_MISMATCH", "The workbook has no sheets.");
  const sheet = workbook.Sheets[sheetName];
  if (!sheet) throw new CetFileError("FILE_SCHEMA_MISMATCH", "The workbook has no sheets.");

  const grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false, defval: "" });
  if (grid.length === 0) throw new CetFileError("FILE_SCHEMA_MISMATCH", "The file has no rows.");

  const headerRow = (grid[0] ?? []).map((h) => String(h ?? "").trim());
  return { headerRow, grid };
}

/**
 * Header detection only — used both by parseCetWorkbook (which then
 * enforces required/duplicate checks) and by the column-mapping preview
 * endpoint (which needs to see what auto-matched even when required
 * columns are still missing, rather than immediately throwing).
 */
function detectHeaders(buffer: ArrayBuffer): DetectedHeaders {
  const { headerRow, grid } = readWorkbookGrid(buffer);
  const columnIndexByKey = new Map<string, number>();
  const duplicateKeys = new Set<string>();

  headerRow.forEach((header, index) => {
    if (!header) return;
    const key = canon(header);
    if (!FIELD_BY_CANONICAL_HEADER[key]) return; // unknown column: ignore, forward-compatible
    if (columnIndexByKey.has(key)) {
      duplicateKeys.add(key);
    } else {
      columnIndexByKey.set(key, index);
    }
  });

  return { headerRow, grid, columnIndexByKey, duplicateKeys };
}

export interface CetColumnPreview {
  rawHeaders: string[];
  autoMatched: Record<string, string>; // canonical key -> display name of the field it matched (informational)
  missingRequired: { key: string; displayName: string }[];
}

/**
 * Dry-run header detection for the frontend's column-mapping step — never
 * throws on missing/ambiguous columns, just reports what it found so the
 * UI can ask the user to resolve anything automatic matching couldn't.
 */
export function previewCetColumns(buffer: ArrayBuffer): CetColumnPreview {
  const { headerRow, columnIndexByKey } = detectHeaders(buffer);
  const autoMatched: Record<string, string> = {};
  for (const key of columnIndexByKey.keys()) {
    autoMatched[key] = DISPLAY_NAME_BY_CANONICAL_HEADER[key] ?? key;
  }
  const missingRequired = REQUIRED_HEADER_KEYS.filter((key) => !columnIndexByKey.has(key)).map((key) => ({
    key,
    displayName: DISPLAY_NAME_BY_CANONICAL_HEADER[key] ?? key,
  }));
  return { rawHeaders: headerRow.filter(Boolean), autoMatched, missingRequired };
}

export function parseCetWorkbook(buffer: ArrayBuffer, manualMapping?: ManualColumnMapping): CetParseResult {
  const { headerRow, grid, columnIndexByKey, duplicateKeys } = detectHeaders(buffer);

  // Manual overrides from the column-mapping UI: find the index of the raw
  // header text the user picked and use it for that canonical key, even if
  // auto-detection didn't recognize it (or recognized something else).
  if (manualMapping) {
    for (const [key, rawHeader] of Object.entries(manualMapping)) {
      const idx = headerRow.findIndex((h) => h === rawHeader);
      if (idx !== -1) columnIndexByKey.set(key, idx);
    }
  }

  if (duplicateKeys.size > 0) {
    throw new CetFileError(
      "FILE_SCHEMA_MISMATCH",
      `Ambiguous/duplicate columns detected for: ${[...duplicateKeys].join(", ")}`,
    );
  }

  const missingRequired = REQUIRED_HEADER_KEYS.filter((key) => !columnIndexByKey.has(key));
  if (missingRequired.length > 0) {
    throw new CetFileError(
      "FILE_SCHEMA_MISMATCH",
      `Missing required column(s): ${missingRequired.map((k) => DISPLAY_NAME_BY_CANONICAL_HEADER[k] ?? k).join(", ")}`,
    );
  }

  function cell(row: unknown[], key: string): string {
    const idx = columnIndexByKey.get(key);
    if (idx === undefined) return "";
    const v = row[idx];
    return v === undefined || v === null ? "" : String(v).trim();
  }

  const rows: CetRow[] = [];
  for (let r = 1; r < grid.length; r++) {
    const row = grid[r] ?? [];
    if (row.every((v) => String(v ?? "").trim() === "")) continue; // blank trailing row

    const rawSourceRow: Record<string, string> = {};
    headerRow.forEach((h, idx) => {
      if (h) rawSourceRow[h] = String(row[idx] ?? "");
    });

    const saleDateRaw = cell(row, "saledate");
    const saleEntryRaw = cell(row, "saleentry");
    const primaryPhoneRaw = cell(row, "primaryphoneno");
    const emailRaw = cell(row, "emailaddress");
    const stateRaw = cell(row, "state");

    rows.push({
      rowNumber: r + 1,
      contractNumber: cell(row, "contractno"),
      saleDateRaw,
      saleDate: parseCetDate(saleDateRaw),
      saleEntryRaw,
      saleEntryDate: parseCetDate(saleEntryRaw),
      purchaserName: cell(row, "purchasername"),
      primaryStreetAddress: cell(row, "primarystreetaddress"),
      secondaryAddress: cell(row, "secondaryaddress"),
      city: cell(row, "city"),
      stateRaw,
      state: stateRaw.toUpperCase(),
      zip: cell(row, "zip"),
      primaryPhoneRaw,
      primaryPhoneNormalized: primaryPhoneRaw.replace(/\D/g, ""),
      emailRaw,
      emailNormalized: emailRaw.toLowerCase(),
      beneficiaryName: cell(row, "beneficiaryname"),
      beneficiaryLastName: cell(row, "beneficiarylastname"),
      beneficiaryFirstName: cell(row, "beneficiaryfirstname"),
      beneficiaryMiddleName: cell(row, "beneficiarymiddlename"),
      beneficiaryPrefix: cell(row, "beneficiaryprefix"),
      salesTypeCd: cell(row, "salestypecd"),
      salesStatusCd: cell(row, "salesstatuscd"),
      salesNeedTypeCd: cell(row, "salesneedtypecd"),
      specialComments: cell(row, "specialcomments"),
      rawSourceRow,
    });
  }

  return { rows, matchedHeaderKeys: [...columnIndexByKey.keys()] };
}
