import type { Kysely } from "kysely";
import type { Database } from "../db/types";
import { runAllAnomalyRules } from "../lib/anomalyRules";
import { upsertJobRun } from "../lib/jobRuns";

const JOB_NAME = "anomaly_scan";

export async function runAnomalyScanJob(db: Kysely<Database>): Promise<void> {
  try {
    await runAllAnomalyRules(db);
    await upsertJobRun(db, JOB_NAME, { status: "SUCCESS" });
  } catch (err) {
    await upsertJobRun(db, JOB_NAME, { status: "ERROR", error: err instanceof Error ? err.message : String(err) }).catch(() => {});
    throw err;
  }
}
