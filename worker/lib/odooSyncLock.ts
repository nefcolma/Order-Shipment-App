/**
 * A lock so two Odoo invoice syncs never run at the same time. Without it, a page reload while
 * the Billing page's automatic check was still running started a second sync, and both tried to
 * insert the same new Odoo invoices ("UNIQUE constraint failed: invoices.odoo_record_id").
 *
 * It is one row in `job_runs` (named below, hidden from Home's freshness panel), taken with a
 * single atomic INSERT … ON CONFLICT DO UPDATE … WHERE: only one caller can change the row, so
 * only one caller gets `changes > 0`. A lock older than the TTL counts as abandoned (the Worker
 * was killed mid-run), so a crash can never leave syncing blocked for good.
 */
export const ODOO_SYNC_LOCK_JOB = "odoo_invoice_sync_lock";
const LOCK_TTL_MS = 4 * 60 * 1000; // a full first sync takes about a minute

async function tryAcquire(d1: D1Database): Promise<boolean> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - LOCK_TTL_MS).toISOString();
  const res = await d1
    .prepare(
      `INSERT INTO job_runs (job_name, last_run_at, last_status) VALUES (?1, ?2, 'RUNNING')
       ON CONFLICT(job_name) DO UPDATE SET last_run_at = excluded.last_run_at, last_status = 'RUNNING'
       WHERE job_runs.last_run_at IS NULL OR job_runs.last_run_at < ?3`,
    )
    .bind(ODOO_SYNC_LOCK_JOB, now.toISOString(), cutoff)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/**
 * Takes the lock. With `waitMs` it keeps trying (every 2 s) while another sync holds it, and says
 * it had to wait — the caller usually wants to re-check whether that other run already did the job.
 */
export async function acquireOdooSyncLock(d1: D1Database, opts: { waitMs?: number } = {}): Promise<{ acquired: boolean; waited: boolean }> {
  if (await tryAcquire(d1)) return { acquired: true, waited: false };
  const deadline = Date.now() + (opts.waitMs ?? 0);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    if (await tryAcquire(d1)) return { acquired: true, waited: true };
  }
  return { acquired: false, waited: (opts.waitMs ?? 0) > 0 };
}

export async function releaseOdooSyncLock(d1: D1Database): Promise<void> {
  await d1.prepare(`DELETE FROM job_runs WHERE job_name = ?1`).bind(ODOO_SYNC_LOCK_JOB).run();
}
