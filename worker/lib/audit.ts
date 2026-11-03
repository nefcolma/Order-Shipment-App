import type { CompiledQuery, Kysely } from "kysely";
import type { Database } from "../db/types";

export interface AuditEntry {
  userId: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  previousValues?: unknown;
  newValues?: unknown;
  reason?: string | null;
  correlationId?: string | null;
}

function auditRow(entry: AuditEntry) {
  return {
    id: crypto.randomUUID(),
    user_id: entry.userId,
    action: entry.action,
    entity_type: entry.entityType,
    entity_id: entry.entityId ?? null,
    previous_values: entry.previousValues !== undefined ? JSON.stringify(entry.previousValues) : null,
    new_values: entry.newValues !== undefined ? JSON.stringify(entry.newValues) : null,
    reason: entry.reason ?? null,
    request_correlation_id: entry.correlationId ?? null,
  };
}

/**
 * Append-only by design: this module intentionally exposes no update/delete.
 * Every mutation anywhere in the app that changes something a human or the
 * spec cares about should call this.
 */
export async function recordAudit(db: Kysely<Database>, entry: AuditEntry): Promise<void> {
  await db.insertInto("audit_log").values(auditRow(entry)).execute();
}

/**
 * The same insert, compiled instead of executed — for putting an audit row in the SAME atomic batch as the change
 * it records (runAtomicBatch), so a change that must be on the record can never be saved without its entry.
 */
export function compileAuditInsert(db: Kysely<Database>, entry: AuditEntry): CompiledQuery {
  return db.insertInto("audit_log").values(auditRow(entry)).compile();
}
