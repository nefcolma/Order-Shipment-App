import type { Kysely } from "kysely";
import type { Database } from "../db/types";
import { recordAudit } from "../lib/audit";
import { upsertJobRun } from "../lib/jobRuns";

const JOB_NAME = "hold_release";

/**
 * Runs on every Cron Trigger tick (every 15 min — see wrangler.jsonc). Moves
 * any ON_HOLD operational order whose eligible_ship_at has passed to
 * READY_TO_SHIP. Naturally idempotent (the WHERE clause only ever matches
 * orders still ON_HOLD) and naturally self-catching-up after downtime —
 * there's no "did midnight run yet today" flag to get out of sync; it just
 * asks "is anything overdue right now" every tick.
 */
export async function runHoldReleaseJob(db: Kysely<Database>): Promise<{ released: number }> {
  const nowIso = new Date().toISOString();

  try {
    const overdue = await db
      .selectFrom("orders")
      .select(["id"])
      .where("order_status", "=", "ON_HOLD")
      .where("import_mode", "=", "OPERATIONAL")
      .where("eligible_ship_at", "<=", nowIso)
      .where("deleted_at", "is", null)
      // Belt-and-suspenders alongside the far-future placeholder
      // eligible_ship_at these orders already carry (PENDING_HOLD_RULE_
      // ELIGIBLE_SHIP_AT in holdEngine.ts) — an order still waiting on its
      // state's hold rule must never auto-release, full stop, regardless
      // of what its placeholder date happens to be.
      .where("pending_hold_rule_state", "is", null)
      .execute();

    for (const order of overdue) {
      await db
        .updateTable("orders")
        .set({ order_status: "READY_TO_SHIP", queue_entered_at: nowIso, updated_at: nowIso })
        .where("id", "=", order.id)
        .where("order_status", "=", "ON_HOLD") // guard against a concurrent transition
        .execute();

      await recordAudit(db, {
        userId: null,
        action: "HOLD_RELEASED",
        entityType: "ORDER",
        entityId: order.id,
        previousValues: { order_status: "ON_HOLD" },
        newValues: { order_status: "READY_TO_SHIP", queue_entered_at: nowIso },
        reason: "Midnight Central release job",
      });
    }

    await upsertJobRun(db, JOB_NAME, { status: "SUCCESS", detail: `Released ${overdue.length} order(s).` });
    return { released: overdue.length };
  } catch (err) {
    await upsertJobRun(db, JOB_NAME, {
      status: "ERROR",
      error: err instanceof Error ? err.message : String(err),
    }).catch(() => {});
    throw err;
  }
}
