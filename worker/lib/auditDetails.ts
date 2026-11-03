/**
 * Readable details for an Audit Log row (2026-10-30). The log stores what changed as JSON in `previous_values` /
 * `new_values`; this turns the pair into "field: before → after" lines, and finds a friendlier name than a
 * truncated UUID for the thing that was changed (an order shows as "Order 810230003809"). Pure functions — the
 * Audit Log page imports them, and they are unit-tested here.
 */
export interface AuditChange {
  field: string;
  /** null = the field had no value before (or there was no "before" at all). */
  before: string | null;
  after: string | null;
}

// Context stored beside the real change: not a change itself, so never listed as one.
const CONTEXT_KEYS = new Set(["changedFields"]);

export function parseAuditJson(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function formatAuditValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "(empty)";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

export function describeAuditChanges(previousRaw: string | null | undefined, newRaw: string | null | undefined): AuditChange[] {
  const previous = parseAuditJson(previousRaw);
  const next = parseAuditJson(newRaw);
  if (!previous && !next) return [];
  const keys = [...new Set([...Object.keys(previous ?? {}), ...Object.keys(next ?? {})])].filter((k) => !CONTEXT_KEYS.has(k));
  const changes: AuditChange[] = [];
  for (const field of keys) {
    const before = previous ? previous[field] : undefined;
    const after = next ? next[field] : undefined;
    // With a "before" on record, only what actually differs is a change; without one, everything recorded is shown.
    if (previous && JSON.stringify(before) === JSON.stringify(after)) continue;
    changes.push({
      field,
      before: previous && before !== undefined ? formatAuditValue(before) : null,
      after: after !== undefined ? formatAuditValue(after) : null,
    });
  }
  return changes;
}

/** "Order 810230003809" when the entry carries an order number, otherwise the start of the entity id. */
export function auditEntityLabel(entry: { entity_id: string | null; previous_values?: string | null; new_values?: string | null }): string {
  const orderNumber = parseAuditJson(entry.new_values)?.orderNumber ?? parseAuditJson(entry.previous_values)?.orderNumber;
  if (typeof orderNumber === "string" && orderNumber) return `Order ${orderNumber}`;
  return entry.entity_id ? `${entry.entity_id.slice(0, 8)}…` : "—";
}
