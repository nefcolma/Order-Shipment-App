/**
 * Rules for "has Odoo been checked recently?". Kept in its own file (no Workers types) so they can
 * be unit-tested on their own.
 *
 * Two uses, same clock (the last successful sync, `job_runs.odoo_invoice_sync`):
 *  - the Billing page checks Odoo by itself when it opens, but only if the last check is older than
 *    a few minutes (`odooSyncCooldown` with a 5-minute window; inside it the check is skipped);
 *  - the "Sync now" buttons refuse to run again until `ODOO_SYNC_MIN_INTERVAL_MINUTES` have passed,
 *    and say how long to wait (`odooSyncCooldown` + `odooSyncCooldownMessage`).
 */

/** "Sync now" won't query Odoo again until this many minutes after the last successful check. */
export const ODOO_SYNC_MIN_INTERVAL_MINUTES = 5;

export interface OdooSyncCooldown {
  /** How long ago the last successful check was. */
  ageSeconds: number;
  /** How long until a new check is allowed (always ≥ 1). */
  remainingSeconds: number;
}

/**
 * Null when a new check is allowed; otherwise how old the last one is and how long to wait.
 * Never checked (or an unreadable timestamp) means allowed.
 */
export function odooSyncCooldown(
  lastSuccessAt: string | null | undefined,
  minIntervalMinutes: number = ODOO_SYNC_MIN_INTERVAL_MINUTES,
  now: Date = new Date(),
): OdooSyncCooldown | null {
  if (!lastSuccessAt) return null;
  const last = new Date(lastSuccessAt).getTime();
  if (Number.isNaN(last)) return null;
  const ageMs = Math.max(0, now.getTime() - last);
  const windowMs = minIntervalMinutes * 60_000;
  if (ageMs >= windowMs) return null;
  return { ageSeconds: Math.floor(ageMs / 1000), remainingSeconds: Math.max(1, Math.ceil((windowMs - ageMs) / 1000)) };
}

/** The legend shown when "Sync now" is pressed too soon (UI copy is English). */
export function odooSyncCooldownMessage(c: OdooSyncCooldown): string {
  const ago = c.ageSeconds < 60 ? "less than a minute ago" : c.ageSeconds < 120 ? "1 minute ago" : `${Math.floor(c.ageSeconds / 60)} minutes ago`;
  const waitMinutes = Math.ceil(c.remainingSeconds / 60);
  const wait = waitMinutes <= 1 ? "1 more minute" : `${waitMinutes} more minutes`;
  return `Odoo was just checked (${ago}). Please wait at least ${wait} before checking again.`;
}
