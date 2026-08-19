import type { Kysely } from "kysely";
import type { Database } from "../db/types";

export interface JobRunInfo {
  status: "SUCCESS" | "ERROR";
  detail?: string;
  error?: string;
}

/**
 * Drives the dashboard's "data freshness" panel (spec §10: last CET upload,
 * last midnight release, last EasyPost sync, last Odoo sync, last anomaly
 * run). last_success_at is only ever advanced on SUCCESS — deliberately
 * left out of the UPDATE payload on ERROR so a failing run doesn't erase
 * the last time the job actually worked.
 */
export async function upsertJobRun(db: Kysely<Database>, jobName: string, info: JobRunInfo): Promise<void> {
  const nowIso = new Date().toISOString();
  const existing = await db.selectFrom("job_runs").select("job_name").where("job_name", "=", jobName).executeTakeFirst();

  const common = {
    last_run_at: nowIso,
    last_status: info.status,
    last_error: info.status === "ERROR" ? (info.error ?? "Unknown error") : null,
    last_detail: info.detail ?? null,
  };

  if (existing) {
    await db
      .updateTable("job_runs")
      .set(info.status === "SUCCESS" ? { ...common, last_success_at: nowIso } : common)
      .where("job_name", "=", jobName)
      .execute();
  } else {
    await db
      .insertInto("job_runs")
      .values({ job_name: jobName, ...common, last_success_at: info.status === "SUCCESS" ? nowIso : null })
      .execute();
  }
}
