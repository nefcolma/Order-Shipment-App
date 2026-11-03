import { Hono } from "hono";
import { getDb } from "../db/client";
import { recordAudit } from "../lib/audit";
import { requireAuth, type AppEnv } from "../middleware/auth";
import {
  ODOO_INVOICE_SYNC_JOB,
  syncOdooInvoices,
  odooConfigFromEnv,
  odooSyncAuditReason,
  odooSyncJobDetail,
  OdooSyncError,
} from "../lib/odooInvoiceSync";
import { upsertJobRun } from "../lib/jobRuns";
import { acquireOdooSyncLock, releaseOdooSyncLock } from "../lib/odooSyncLock";
import { odooSyncCooldown, odooSyncCooldownMessage } from "../lib/odooSyncFreshness";
import { shipToName } from "./shipmentsDashboard";

export const invoicesRoutes = new Hono<AppEnv>();
invoicesRoutes.use("*", requireAuth);

const LIST_LIMIT = 500;

// Left-joined to orders (not inner) since UNMATCHED/most SUGGESTED rows
// have no order_id yet — matchedOrderName is simply null for those, same
// as contract_number already is. Reuses shipToName() (already exported
// for this exact cross-file reason) rather than re-deriving the Legacy_
// prefix convention a second time, so a confirmed invoice's displayed
// name can never drift from what Shipped/For Shipping would show for the
// same order.
invoicesRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  const rows = await db
    .selectFrom("invoices")
    .leftJoin("orders", "orders.id", "invoices.order_id")
    .select([
      "invoices.id",
      "invoices.invoice_number",
      "invoices.contract_number",
      "invoices.order_id",
      "invoices.invoice_date",
      "invoices.amount",
      "invoices.match_confidence",
      "orders.shipping_recipient_name",
      "orders.category",
    ])
    .orderBy("invoices.invoice_date", "desc")
    .limit(LIST_LIMIT)
    .execute();

  return c.json(
    rows.map((r) => ({
      id: r.id,
      invoice_number: r.invoice_number,
      contract_number: r.contract_number,
      order_id: r.order_id,
      invoice_date: r.invoice_date,
      amount: r.amount,
      match_confidence: r.match_confidence,
      matchedOrderName: r.shipping_recipient_name ? shipToName({ shipping_recipient_name: r.shipping_recipient_name, category: r.category }) : null,
    })),
  );
});

/**
 * Manual "Sync now" (Invoices page). The same read-only sync the every-other-day
 * scheduled run uses — see worker/lib/odooInvoiceSync.ts.
 */
invoicesRoutes.post("/sync", async (c) => {
  const config = odooConfigFromEnv(c.env);
  if (!config) return c.json({ error: "ODOO_NOT_CONFIGURED", message: "Odoo credentials are not set up on this Worker." }, 500);

  const db = getDb(c.env.DB);
  const user = c.get("user");

  // Same rule as the Billing page's button: not again until 5 minutes after the last check.
  const lastRun = await db.selectFrom("job_runs").select("last_success_at").where("job_name", "=", ODOO_INVOICE_SYNC_JOB).executeTakeFirst();
  const cooldown = odooSyncCooldown(lastRun?.last_success_at);
  if (cooldown) {
    c.header("Retry-After", String(cooldown.remainingSeconds));
    return c.json(
      {
        error: "SYNC_TOO_SOON",
        message: odooSyncCooldownMessage(cooldown),
        retryAfterSeconds: cooldown.remainingSeconds,
        lastSyncedAt: lastRun?.last_success_at ?? null,
      },
      429,
    );
  }

  const lock = await acquireOdooSyncLock(c.env.DB);
  if (!lock.acquired) {
    return c.json({ error: "SYNC_ALREADY_RUNNING", message: "An Odoo sync is already running. Try again in a minute." }, 409);
  }

  let summary;
  try {
    summary = await syncOdooInvoices(db, c.env.DB, config);
  } catch (err) {
    if (err instanceof OdooSyncError) return c.json({ error: "ODOO_REQUEST_FAILED", message: err.message, ...err.partial }, 502);
    throw err;
  } finally {
    await releaseOdooSyncLock(c.env.DB);
  }

  // Same job record as the scheduled run, so "last synced" (shown on Billing) is right
  // whichever button or schedule ran last.
  await upsertJobRun(db, ODOO_INVOICE_SYNC_JOB, { status: "SUCCESS", detail: odooSyncJobDetail(summary) });
  await recordAudit(db, {
    userId: user.id,
    action: "INVOICES_SYNCED_FROM_ODOO",
    entityType: "INVOICE",
    entityId: null,
    newValues: { ...summary },
    reason: odooSyncAuditReason(summary, "Synced Smart Orders invoices from Odoo"),
    correlationId: c.get("correlationId"),
  });

  return c.json(summary);
});

invoicesRoutes.patch("/:invoiceId", async (c) => {
  const invoiceId = c.req.param("invoiceId");
  if (!invoiceId) return c.json({ error: "INVALID_INPUT" }, 400);

  const db = getDb(c.env.DB);
  const user = c.get("user");
  const existing = await db.selectFrom("invoices").selectAll().where("id", "=", invoiceId).executeTakeFirst();
  if (!existing) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const rawContractNumber = typeof body?.contract_number === "string" ? body.contract_number.trim() : "";
  const contractNumber = rawContractNumber || null;

  let orderId: string | null = null;
  if (contractNumber) {
    const order = await db.selectFrom("orders").select("id").where("contract_number", "=", contractNumber).where("deleted_at", "is", null).executeTakeFirst();
    if (!order) {
      return c.json({ error: "ORDER_NOT_FOUND", message: `No order found with Contract Number ${contractNumber}.` }, 404);
    }
    orderId = order.id;
  }

  await db
    .updateTable("invoices")
    .set({ contract_number: contractNumber, order_id: orderId, match_confidence: contractNumber ? "CONFIRMED" : "UNMATCHED" })
    .where("id", "=", invoiceId)
    .execute();

  await recordAudit(db, {
    userId: user.id,
    action: "INVOICE_MANUALLY_LINKED",
    entityType: "INVOICE",
    entityId: invoiceId,
    previousValues: { contract_number: existing.contract_number, order_id: existing.order_id },
    newValues: { contract_number: contractNumber, order_id: orderId },
    correlationId: c.get("correlationId"),
  });

  const updated = await db.selectFrom("invoices").selectAll().where("id", "=", invoiceId).executeTakeFirstOrThrow();
  return c.json(updated);
});
