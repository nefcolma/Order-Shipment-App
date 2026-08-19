export interface DedupeInFileResult<T> {
  canonical: T[];
  duplicates: Array<{
    row: T;
    issueCode: "DUPLICATE_IN_FILE" | "CONFLICTING_DUPLICATE";
    conflictsWithRowNumber: number;
  }>;
}

/**
 * Within-file duplicate detection (spec §6): the first valid occurrence of a
 * Contract Number is canonical; later occurrences are skipped. If a later
 * occurrence's data actually differs from the first, it's flagged
 * CONFLICTING_DUPLICATE (higher severity) instead of plain DUPLICATE_IN_FILE.
 */
export function dedupeInFile<T extends { contractNumber: string; rowNumber: number }>(rows: T[]): DedupeInFileResult<T> {
  const seen = new Map<string, T>();
  const canonical: T[] = [];
  const duplicates: DedupeInFileResult<T>["duplicates"] = [];

  for (const row of rows) {
    const existing = seen.get(row.contractNumber);
    if (!existing) {
      seen.set(row.contractNumber, row);
      canonical.push(row);
      continue;
    }
    duplicates.push({
      row,
      issueCode: rowsConflict(existing, row) ? "CONFLICTING_DUPLICATE" : "DUPLICATE_IN_FILE",
      conflictsWithRowNumber: existing.rowNumber,
    });
  }

  return { canonical, duplicates };
}

function rowsConflict<T extends object>(a: T, b: T): boolean {
  const recordA = a as Record<string, unknown>;
  const recordB = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(recordA), ...Object.keys(recordB)]);
  for (const key of keys) {
    if (key === "rowNumber" || key === "rawSourceRow") continue;
    if (JSON.stringify(recordA[key]) !== JSON.stringify(recordB[key])) return true;
  }
  return false;
}
