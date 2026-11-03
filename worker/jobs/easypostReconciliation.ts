import type { Kysely } from "kysely";
import type { Database } from "../db/types";
import { getTracker, EasyPostError } from "../lib/easypost";
import { applyTrackerSnapshot } from "../lib/shipmentSync";
import { upsertJobRun } from "../lib/jobRuns";
import { oldShipmentCutoffIso, stillWorthRechecking } from "../lib/oldShipments";

const JOB_NAME = "easypost_reconciliation";
const STALE_AFTER_MS = 6 * 60 * 60 * 1000; // 6 hours since last successful sync
const ANOMALY_AFTER_MS = 24 * 60 * 60 * 1000; // flag as an anomaly after 24h stale
const MAX_PER_TICK = 150;
export const TERMINAL_SHIPMENT_STATUSES = ["DELIVERED", "RETURN_TO_SENDER", "CANCELED"];

/**
 * Spec §5.3/§16.2: never lose the order, keep the last known-good status,
 * mark stale data, retry, avoid duplicate shipment creation (we only ever
 * re-fetch an existing tracker here, never create one), surface last
 * successful sync, and raise an anomaly past a threshold.
 */
export async function runEasyPostReconciliationJob(db: Kysely<Database>, apiKey: string | undefined): Promise<{ checked: number; failed: number }> {
  if (!apiKey) {
    await upsertJobRun(db, JOB_NAME, { status: "ERROR", error: "EASYPOST_API_KEY not configured" });
    return { checked: 0, failed: 0 };
  }

  const staleThreshold = new Date(Date.now() - STALE_AFTER_MS).toISOString();

  try {
    const candidates = await db
      .selectFrom("shipments")
      .selectAll()
      .where("provider_tracker_id", "is not", null)
      .where("normalized_status", "not in", TERMINAL_SHIPMENT_STATUSES as never[])
      // An UNKNOWN shipment older than 150 days is never re-checked: the carrier
      // returns no history that old, so it can't change (see oldShipments.ts).
      .where(stillWorthRechecking(oldShipmentCutoffIso()))
      .where((eb) => eb.or([eb("last_synced_at", "is", null), eb("last_synced_at", "<", staleThreshold)]))
      // Oldest-synced first, and a bounded number per 15-minute tick: each
      // tracker costs 1 EasyPost call + ~15 D1 queries, and a Worker invocation
      // dies at ~10,000 subrequests. Bulk-linking hundreds of orders at once
      // (2026-10-16) made one unbounded tick able to cross that line and
      // mislabel healthy shipments as "failed"/stale. The rest simply wait for
      // the next tick (they are all stale-eligible until synced).
      .orderBy("last_synced_at", "asc")
      .limit(MAX_PER_TICK)
      .execute();

    let failed = 0;

    for (const shipment of candidates) {
      if (!shipment.provider_tracker_id) continue;

      try {
        const tracker = await getTracker(apiKey, shipment.provider_tracker_id);
        await applyTrackerSnapshot(db, shipment, tracker);
      } catch (err) {
        failed += 1;
        await db
          .updateTable("shipments")
          .set({ sync_stale: 1, updated_at: new Date().toISOString() })
          .where("id", "=", shipment.id)
          .execute();

        const staleForMs = shipment.last_synced_at ? Date.now() - new Date(shipment.last_synced_at).getTime() : Infinity;
        if (staleForMs >= ANOMALY_AFTER_MS) {
          const alreadyFlagged = await db
            .selectFrom("anomalies")
            .select("id")
            .where("finding_type", "=", "SHIPMENT_SYNC_STALE")
            .where("scope", "=", shipment.order_id)
            .where("status", "=", "OPEN")
            .executeTakeFirst();

          if (!alreadyFlagged) {
            await db
              .insertInto("anomalies")
              .values({
                id: crypto.randomUUID(),
                finding_type: "SHIPMENT_SYNC_STALE",
                scope: shipment.order_id,
                severity: "MEDIUM",
                confidence: 1,
                title: "Shipment tracking hasn't synced in over 24 hours",
                explanation: `EasyPost sync for shipment ${shipment.id} has been failing since ${shipment.last_synced_at ?? "it was created"}. Last error: ${err instanceof EasyPostError ? JSON.stringify(err.body) : String(err)}`,
                evidence: JSON.stringify({ shipmentId: shipment.id, trackerId: shipment.provider_tracker_id }),
                recommended_action: "An admin can trigger a manual resync, or check EasyPost's status directly.",
                affected_record_count: 1,
                generator_type: "RULE",
                generator_version: "1",
              })
              .execute();
          }
        }
      }
    }

    await upsertJobRun(db, JOB_NAME, {
      status: "SUCCESS",
      detail: `Checked ${candidates.length} shipment(s), ${failed} failed.`,
    });
    return { checked: candidates.length, failed };
  } catch (err) {
    await upsertJobRun(db, JOB_NAME, { status: "ERROR", error: err instanceof Error ? err.message : String(err) }).catch(() => {});
    throw err;
  }
}
