import { describe, it, expect } from "vitest";
import * as XLSX from "xlsx";
import { parseCetWorkbook, parseCetDate, CetFileError } from "./cetParser";

const BASE_HEADERS = [
  "Contract No.",
  "Sale Date",
  "Purchaser Name",
  "Primary Street Address",
  "City",
  "State",
  "Zip",
  "Primary Phone No.",
  "E-Mail Address",
  "Beneficiary Name",
  "Beneficiary -Last Name",
  "Beneficiary -First Name",
  "Beneficiary -Middle Name",
  "Beneficiary -Prefix",
  "Sale Entry",
  "Sales type Cd",
  "Sales Status Cd",
  "Sales Need type Cd",
  "Special Comments",
];

function buildWorkbookBuffer(headers: string[], rows: unknown[][]): ArrayBuffer {
  const sheet = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet, "Smart Contracts Details");
  const out = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  return out;
}

function sampleRow(overrides: Record<string, unknown> = {}): unknown[] {
  const values: Record<string, unknown> = {
    "Contract No.": "8473000147284",
    "Sale Date": "5/6/26",
    "Purchaser Name": "Jane Doe",
    "Primary Street Address": "123 Main St",
    City: "Seattle",
    State: "WA",
    Zip: "98501",
    "Primary Phone No.": "(555) 123-4567",
    "E-Mail Address": "Jane.Doe@Example.com",
    "Beneficiary Name": "John Doe",
    "Beneficiary -Last Name": "Doe",
    "Beneficiary -First Name": "John",
    "Beneficiary -Middle Name": "",
    "Beneficiary -Prefix": "",
    "Sale Entry": "5/7/26",
    "Sales type Cd": "Self-Generated",
    "Sales Status Cd": "Open",
    "Sales Need type Cd": "PN",
    "Special Comments": "",
    ...overrides,
  };
  return BASE_HEADERS.map((h) => values[h] ?? "");
}

describe("parseCetDate", () => {
  it("parses M/D/YY with 2-digit year", () => {
    expect(parseCetDate("5/7/26")).toBe("2026-05-07");
  });
  it("parses M/D/YYYY", () => {
    expect(parseCetDate("5/7/2026")).toBe("2026-05-07");
  });
  it("parses a zero-padded ISO date", () => {
    expect(parseCetDate("2026-05-07")).toBe("2026-05-07");
  });
  it("parses an Excel serial number", () => {
    // Derive the serial the same way real Excel exports would encode it
    // (1900 date system, epoch 1899-12-30) rather than hand-computing a
    // magic number.
    const serial = Math.round((Date.UTC(2026, 4, 7) - Date.UTC(1899, 11, 30)) / 86_400_000);
    expect(parseCetDate(String(serial))).toBe("2026-05-07");
  });
  it("returns null for garbage input", () => {
    expect(parseCetDate("not a date")).toBeNull();
    expect(parseCetDate("13/40/26")).toBeNull();
    expect(parseCetDate("")).toBeNull();
  });
});

describe("parseCetWorkbook", () => {
  it("parses a valid file and preserves Contract Number as a string (no leading-zero loss)", () => {
    const buf = buildWorkbookBuffer(BASE_HEADERS, [sampleRow({ "Contract No.": "0047300014" })]);
    const result = parseCetWorkbook(buf);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.contractNumber).toBe("0047300014");
  });

  it("tolerates the real-world header spacing quirk (no space after the hyphen) and header whitespace/case variation", () => {
    const weirdHeaders = BASE_HEADERS.map((h) => h.toUpperCase());
    const buf = buildWorkbookBuffer(weirdHeaders, [sampleRow()]);
    const result = parseCetWorkbook(buf);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.beneficiaryLastName).toBe("Doe");
  });

  it("parses correctly when Secondary Address is entirely absent (matches real operational CET exports)", () => {
    const buf = buildWorkbookBuffer(BASE_HEADERS, [sampleRow()]);
    const result = parseCetWorkbook(buf);
    expect(result.rows[0]?.secondaryAddress).toBe("");
  });

  it("skips blank trailing rows", () => {
    const buf = buildWorkbookBuffer(BASE_HEADERS, [sampleRow(), ["", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", ""]]);
    const result = parseCetWorkbook(buf);
    expect(result.rows).toHaveLength(1);
  });

  it("preserves a ZIP+4 value verbatim", () => {
    const buf = buildWorkbookBuffer(BASE_HEADERS, [sampleRow({ Zip: "98501-1234" })]);
    const result = parseCetWorkbook(buf);
    expect(result.rows[0]?.zip).toBe("98501-1234");
  });

  it("flags an unparseable date but still returns the raw value for the validation layer to report", () => {
    const buf = buildWorkbookBuffer(BASE_HEADERS, [sampleRow({ "Sale Entry": "not-a-date" })]);
    const result = parseCetWorkbook(buf);
    expect(result.rows[0]?.saleEntryDate).toBeNull();
    expect(result.rows[0]?.saleEntryRaw).toBe("not-a-date");
  });

  it("rejects a file missing a required column", () => {
    const headersMissingState = BASE_HEADERS.filter((h) => h !== "State");
    const buf = buildWorkbookBuffer(headersMissingState, [sampleRow().slice(0, headersMissingState.length)]);
    expect(() => parseCetWorkbook(buf)).toThrow(CetFileError);
  });

  it("rejects a file with ambiguous/duplicate columns", () => {
    const dupedHeaders = [...BASE_HEADERS, "CONTRACT NO."]; // canonicalizes to the same key as "Contract No."
    const buf = buildWorkbookBuffer(dupedHeaders, [[...sampleRow(), "8473000147284"]]);
    expect(() => parseCetWorkbook(buf)).toThrow(CetFileError);
  });

  it("normalizes state to uppercase and email to lowercase, while preserving raw values", () => {
    const buf = buildWorkbookBuffer(BASE_HEADERS, [sampleRow({ State: "wa", "E-Mail Address": "Jane.Doe@Example.com" })]);
    const result = parseCetWorkbook(buf);
    expect(result.rows[0]?.state).toBe("WA");
    expect(result.rows[0]?.stateRaw).toBe("wa");
    expect(result.rows[0]?.emailNormalized).toBe("jane.doe@example.com");
    expect(result.rows[0]?.emailRaw).toBe("Jane.Doe@Example.com");
  });
});
