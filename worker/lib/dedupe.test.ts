import { describe, it, expect } from "vitest";
import { dedupeInFile } from "./dedupe";

interface Row {
  rowNumber: number;
  contractNumber: string;
  state: string;
}

describe("dedupeInFile", () => {
  it("passes through rows with no duplicates", () => {
    const rows: Row[] = [
      { rowNumber: 2, contractNumber: "A1", state: "WA" },
      { rowNumber: 3, contractNumber: "A2", state: "CA" },
    ];
    const result = dedupeInFile(rows);
    expect(result.canonical).toEqual(rows);
    expect(result.duplicates).toHaveLength(0);
  });

  it("keeps the first occurrence and flags an identical repeat as DUPLICATE_IN_FILE", () => {
    const rows: Row[] = [
      { rowNumber: 2, contractNumber: "A1", state: "WA" },
      { rowNumber: 5, contractNumber: "A1", state: "WA" },
    ];
    const result = dedupeInFile(rows);
    expect(result.canonical).toEqual([rows[0]]);
    expect(result.duplicates).toEqual([{ row: rows[1], issueCode: "DUPLICATE_IN_FILE", conflictsWithRowNumber: 2 }]);
  });

  it("flags a repeat with different data as CONFLICTING_DUPLICATE (higher severity)", () => {
    const rows: Row[] = [
      { rowNumber: 2, contractNumber: "A1", state: "WA" },
      { rowNumber: 5, contractNumber: "A1", state: "CA" },
    ];
    const result = dedupeInFile(rows);
    expect(result.canonical).toEqual([rows[0]]);
    expect(result.duplicates[0]?.issueCode).toBe("CONFLICTING_DUPLICATE");
  });

  it("handles more than two occurrences of the same contract number", () => {
    const rows: Row[] = [
      { rowNumber: 2, contractNumber: "A1", state: "WA" },
      { rowNumber: 5, contractNumber: "A1", state: "WA" },
      { rowNumber: 9, contractNumber: "A1", state: "CA" },
    ];
    const result = dedupeInFile(rows);
    expect(result.canonical).toEqual([rows[0]]);
    expect(result.duplicates).toHaveLength(2);
    expect(result.duplicates.every((d) => d.conflictsWithRowNumber === 2)).toBe(true);
  });
});
