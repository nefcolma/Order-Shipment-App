import { describe, it, expect } from "vitest";
import * as XLSX from "xlsx";
import { sanitizeCell, buildWorkbookBuffer, buildCsvBuffer, type ReportColumn } from "./reportEngine";

describe("sanitizeCell (formula-injection protection, spec §17)", () => {
  it("prefixes values starting with =, +, -, @ with a single quote", () => {
    expect(sanitizeCell("=SUM(A1:A10)")).toBe("'=SUM(A1:A10)");
    expect(sanitizeCell("+1234567890")).toBe("'+1234567890");
    expect(sanitizeCell("-1234567890")).toBe("'-1234567890");
    expect(sanitizeCell("@SUM")).toBe("'@SUM");
  });

  it("leaves ordinary text and numbers untouched", () => {
    expect(sanitizeCell("John Doe")).toBe("John Doe");
    expect(sanitizeCell(42)).toBe(42);
    expect(sanitizeCell("")).toBe("");
  });

  it("passes null/undefined through as null", () => {
    expect(sanitizeCell(null)).toBeNull();
    expect(sanitizeCell(undefined)).toBeNull();
  });
});

interface Row {
  name: string;
  note: string;
}

const columns: ReportColumn<Row>[] = [
  { header: "Name", value: (r) => r.name },
  { header: "Note", value: (r) => r.note },
];

describe("buildWorkbookBuffer / buildCsvBuffer", () => {
  it("produces a readable workbook with sanitized formula-like content", () => {
    const rows: Row[] = [{ name: "=cmd|'/c calc'!A1", note: "normal" }];
    const buffer = buildWorkbookBuffer(columns, rows, "Sheet1");
    const wb = XLSX.read(buffer, { type: "array" });
    const sheet = wb.Sheets[wb.SheetNames[0] as string];
    const grid = XLSX.utils.sheet_to_json<string[]>(sheet as XLSX.WorkSheet, { header: 1, raw: false });
    expect(grid[1]?.[0]).toBe("'=cmd|'/c calc'!A1");
  });

  it("produces valid CSV with sanitized content", () => {
    const rows: Row[] = [{ name: "=evil()", note: "fine" }];
    const csv = new TextDecoder().decode(buildCsvBuffer(columns, rows));
    expect(csv).toContain("'=evil()");
  });
});
