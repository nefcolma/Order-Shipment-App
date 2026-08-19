import type { Kysely } from "kysely";
import type { Database } from "../db/types";

export interface AnomalyFinding {
  findingType: string;
  scope: string | null;
  severity: "LOW" | "MEDIUM" | "HIGH";
  confidence: number;
  title: string;
  explanation: string;
  evidence: unknown;
  recommendedAction: string;
  affectedRecordCount: number;
  generatorType: "RULE" | "STATISTICAL" | "AI";
}

/**
 * Never invent findings (spec §9/§11 — explicit, repeated requirement).
 * Rules only ever call this with concrete evidence already in hand.
 * Idempotent by (finding_type, scope): an already-OPEN finding for the same
 * thing gets its evidence/last_detected_at refreshed instead of duplicating.
 */
export async function upsertAnomaly(db: Kysely<Database>, finding: AnomalyFinding): Promise<void> {
  const nowIso = new Date().toISOString();
  const existing = await db
    .selectFrom("anomalies")
    .selectAll()
    .where("finding_type", "=", finding.findingType)
    .where("scope", finding.scope === null ? "is" : "=", finding.scope)
    .where("status", "=", "OPEN")
    .executeTakeFirst();

  if (existing) {
    await db
      .updateTable("anomalies")
      .set({
        last_detected_at: nowIso,
        evidence: JSON.stringify(finding.evidence),
        affected_record_count: finding.affectedRecordCount,
        confidence: finding.confidence,
      })
      .where("id", "=", existing.id)
      .execute();
    return;
  }

  await db
    .insertInto("anomalies")
    .values({
      id: crypto.randomUUID(),
      finding_type: finding.findingType,
      scope: finding.scope,
      severity: finding.severity,
      confidence: finding.confidence,
      title: finding.title,
      explanation: finding.explanation,
      evidence: JSON.stringify(finding.evidence),
      recommended_action: finding.recommendedAction,
      affected_record_count: finding.affectedRecordCount,
      generator_type: finding.generatorType,
      generator_version: "1",
    })
    .execute();
}

/** Auto-resolve a still-open finding once its underlying condition clears. */
export async function autoResolveIfOpen(db: Kysely<Database>, findingType: string, scope: string | null): Promise<void> {
  await db
    .updateTable("anomalies")
    .set({ status: "RESOLVED", resolved_at: new Date().toISOString(), resolution_notes: "Auto-resolved: condition no longer detected." })
    .where("finding_type", "=", findingType)
    .where("scope", scope === null ? "is" : "=", scope)
    .where("status", "=", "OPEN")
    .execute();
}
