import type { Kysely } from "kysely";
import type { Database } from "../db/types";
import { upsertJobRun } from "../lib/jobRuns";
import { recordAudit } from "../lib/audit";
import { acquireOdooSyncLock, releaseOdooSyncLock } from "../lib/odooSyncLock";
import {
  ODOO_INVOICE_SYNC_JOB as JOB_NAME,
  odooConfigFromEnv,
  odooSyncAuditReason,
  odooSyncJobDetail,
  syncOdooInvoices,
  OdooSyncError,
} from "../lib/odooInvoiceSync";
// Every other day (owner's request, 2026-10-21: "cada tercer día, para no saturar
// el sistema"). The Cron fires every 15 minutes, so "due" means 47.5 hours since
// the last success — it lands on the first tick after that, i.e. about every 48 h.
const RUN_EVERY_MS = 47.5 * 60 * 60 * 1000;
// If Odoo (or the database) fails, try again in an hour rather than every 15 minutes.
const RETRY_AFTER_FAILURE_MS = 60 * 60 * 1000;

/**
 * Scheduled run of the same read-only Odoo invoice sync as the Invoices page's
 * "Sync now" button: links each order to the Odoo invoice(s) that bill it and
 * sets Invoice = Yes, so the Shipped tab fills in by itself. Only reads Odoo;
 * writes only this app's own tables. A run costs ~25 Odoo/D1 calls plus a batch
 * per 30 changed invoices / 50 new links — nothing at all when nothing changed,
 * because unchanged rows are not rewritten.
 */
export async function runOdooInvoiceSyncJob(
  db: Kysely<Database>,
  d1: D1Database,
  env: { ODOO_URL?: string; ODOO_DB?: string; ODOO_USERNAME?: string; ODOO_API_KEY?: string },
): Promise<void> {
  const config = odooConfigFromEnv(env);
  if (!config) return;

  const row = await db.selectFrom("job_runs").selectAll().where("job_name", "=", JOB_NAME).executeTakeFirst();
  const now = Date.now();
  const lastSuccess = row?.last_success_at ? new Date(row.last_success_at).getTime() : 0;
  if (now - lastSuccess < RUN_EVERY_MS) return; // not due yet
  const lastAttempt = row?.last_run_at ? new Date(row.last_run_at).getTime() : 0;
  if (row?.last_status === "ERROR" && now - lastAttempt < RETRY_AFTER_FAILURE_MS) return; // failed recently

  // A person's check (Billing page / Invoices page) may be running right now — skip, the next tick retries.
  const lock = await acquireOdooSyncLock(d1);
  if (!lock.acquired) return;

  try {
    const summary = await syncOdooInvoices(db, d1, config);
    await upsertJobRun(db, JOB_NAME, {
      status: "SUCCESS",
      detail: odooSyncJobDetail(summary),
    });
    // Only worth an audit row when something actually changed.
    if (summary.created + summary.updated + summary.orderLinks + summary.flaggedYes > 0) {
      await recordAudit(db, {
        userId: null,
        action: "INVOICES_SYNCED_FROM_ODOO",
        entityType: "INVOICE",
        entityId: null,
        newValues: { ...summary, scheduled: true },
        reason: odooSyncAuditReason(summary, "Scheduled Odoo invoice sync (every other day)"),
      });
    }
  } catch (err) {
    const message = err instanceof OdooSyncError || err instanceof Error ? err.message : String(err);
    await upsertJobRun(db, JOB_NAME, { status: "ERROR", error: message });
    throw err;
  } finally {
    await releaseOdooSyncLock(d1);
  }
}
