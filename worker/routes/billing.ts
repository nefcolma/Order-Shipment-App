import { Hono, type Context } from "hono";
import { sql, type Kysely, type Selectable } from "kysely";
import { zipSync } from "fflate";
import { getDb } from "../db/client";
import { chunk, runAtomicBatch } from "../db/batch";
import type { BillingInvoicesTable, Database } from "../db/types";
import { recordAudit } from "../lib/audit";
import { upsertJobRun } from "../lib/jobRuns";
import {
  ODOO_INVOICE_SYNC_JOB,
  odooConfigFromEnv,
  odooSyncAuditReason,
  odooSyncJobDetail,
  syncOdooInvoices,
  OdooSyncError,
} from "../lib/odooInvoiceSync";
import { currentCentralDateKey } from "../lib/centralTime";
import {
  GENERAL_LOCATION,
  INVOICE_NUMBER_PREFIX,
  buildInvoiceLines,
  customerNameFor,
  dueDateFor,
  firstBillingWeekEnd,
  formatInvoiceNumber,
  isThursday,
  locationCodeFor,
  manualPresets,
  normalizeLines,
  staleDraftMessage,
  sumLines,
  thursdayOnOrAfter,
  weekStartFor,
  type InvoiceLine,
} from "../lib/billing";
import { ODOO_SYNC_MIN_INTERVAL_MINUTES, odooSyncCooldown, odooSyncCooldownMessage, type OdooSyncCooldown } from "../lib/odooSyncFreshness";
import { acquireOdooSyncLock, releaseOdooSyncLock } from "../lib/odooSyncLock";
import { BILLING_DOCUMENT } from "../lib/billingDocument";
import { loadBillableOrders, loadFeeSchedule } from "../lib/billingData";
import { invoicePdfFileName, renderInvoicePdf, type InvoicePdfInput } from "../lib/billingPdf";
import { urnPriceByDay } from "../lib/urnPrices";
import { saveUrnPrices } from "../lib/urnPriceStore";
import { requireAuth, requireBillingAccess, requireRole, type AppEnv } from "../middleware/auth";

/**
 * Billing: weekly invoices per Smart location, created, numbered and exported
 * to PDF here. Nothing in this file talks to Odoo (a later phase creates DRAFT
 * backups there). Available to ADMIN and the restricted BILLING profile only.
 *
 * Lifecycle: DRAFT (editable, its shipments are reserved) -> ISSUED (numbered,
 * locked, orders flagged Invoice = Yes) -> optionally VOID (frees the shipments
 * so they can be billed again; the number is retired, never reused).
 */
export const billingRoutes = new Hono<AppEnv>();
billingRoutes.use("*", requireAuth, requireBillingAccess);

type InvoiceRow = Selectable<BillingInvoicesTable>;

const LINK_FIRST_BATCH = 30;
const LINK_BATCH = 50;

function parseLines(json: string): InvoiceLine[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as InvoiceLine[]) : [];
  } catch {
    return [];
  }
}

/**
 * Orders on DRAFT invoices that are now marked Invoice = Yes — drafts that have gone stale because
 * Odoo (the sync) or staff flagged them after the draft was made. Returns contract numbers per
 * invoice id. One join query (no id lists, so no bound-parameter ceiling). Used to warn before
 * issuing (overview + editor) and to refuse the issue itself.
 */
async function loadStaleDraftOrders(db: Kysely<Database>, scope: { invoiceId: string } | { weekEnd: string }): Promise<Map<string, string[]>> {
  const base = db
    .selectFrom("billing_invoice_shipments as bs")
    .innerJoin("orders as o", "o.id", "bs.order_id")
    .innerJoin("billing_invoices as i", "i.id", "bs.invoice_id")
    .select(["bs.invoice_id as invoiceId", "o.contract_number as contractNumber"])
    .where("i.status", "=", "DRAFT")
    .where("o.invoice_sent", "=", "YES");
  const rows = await ("invoiceId" in scope ? base.where("i.id", "=", scope.invoiceId) : base.where("i.week_end", "=", scope.weekEnd)).execute();
  const byInvoice = new Map<string, string[]>();
  for (const r of rows) {
    const list = byInvoice.get(r.invoiceId) ?? [];
    if (!list.includes(r.contractNumber)) list.push(r.contractNumber);
    byInvoice.set(r.invoiceId, list);
  }
  return byInvoice;
}

function summary(inv: InvoiceRow) {
  return {
    id: inv.id,
    locationCode: inv.location_code,
    customerName: inv.customer_name,
    weekStart: inv.week_start,
    weekEnd: inv.week_end,
    invoiceDate: inv.invoice_date,
    dueDate: inv.due_date,
    status: inv.status,
    invoiceNumber: inv.invoice_number,
    orderCount: inv.order_count,
    total: inv.total,
    createdAt: inv.created_at,
    issuedAt: inv.issued_at,
  };
}

function toPdfInput(inv: InvoiceRow): InvoicePdfInput {
  return {
    invoiceNumber: inv.invoice_number,
    status: inv.status,
    customerName: inv.customer_name,
    locationCode: inv.location_code,
    invoiceDate: inv.invoice_date,
    dueDate: inv.due_date,
    orderCount: inv.order_count,
    total: inv.total,
    notes: inv.notes,
    lines: parseLines(inv.lines_json),
  };
}

function validWeekEnd(value: unknown): { ok: true; weekEnd: string } | { ok: false; message: string } {
  if (typeof value !== "string" || !isThursday(value)) return { ok: false, message: "week_end must be a Thursday (YYYY-MM-DD)." };
  if (value < firstBillingWeekEnd()) {
    return { ok: false, message: `Billing in the dashboard starts with the week ending ${firstBillingWeekEnd()}; earlier weeks were invoiced in Odoo.` };
  }
  return { ok: true, weekEnd: value };
}

function validLocation(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  return /^\d{4}$/.test(v) || v === GENERAL_LOCATION ? v : null;
}

function isValidDateKey(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

async function getInvoice(db: Kysely<Database>, id: string): Promise<InvoiceRow | undefined> {
  return db.selectFrom("billing_invoices").selectAll().where("id", "=", id).executeTakeFirst();
}

async function currentCounter(db: Kysely<Database>) {
  const year = Number(currentCentralDateKey().slice(0, 4));
  const row = await db.selectFrom("billing_counters").select("next_number").where("year", "=", year).executeTakeFirst();
  const next = row?.next_number ?? 1;
  return { year, nextNumber: next, formatted: formatInvoiceNumber(year, next) };
}

/** Insert a draft and reserve its shipments atomically (in a few batches for big ones; undone if a later batch fails). */
async function insertDraft(
  c: { env: { DB: D1Database } },
  db: Kysely<Database>,
  invoice: { id: string; locationCode: string; weekEnd: string; invoiceDate: string; userId: string; lines: InvoiceLine[]; orderCount: number },
  links: Array<{ shipmentId: string; orderId: string }>,
): Promise<void> {
  const total = sumLines(invoice.lines);
  const insert = db
    .insertInto("billing_invoices")
    .values({
      id: invoice.id,
      location_code: invoice.locationCode,
      customer_name: customerNameFor(invoice.locationCode),
      week_start: weekStartFor(invoice.weekEnd),
      week_end: invoice.weekEnd,
      invoice_date: invoice.invoiceDate,
      due_date: dueDateFor(invoice.invoiceDate),
      status: "DRAFT",
      order_count: invoice.orderCount,
      total,
      lines_json: JSON.stringify(invoice.lines),
      created_by: invoice.userId,
    })
    .compile();
  const linkQuery = (l: { shipmentId: string; orderId: string }) =>
    db.insertInto("billing_invoice_shipments").values({ invoice_id: invoice.id, shipment_id: l.shipmentId, order_id: l.orderId }).compile();

  await runAtomicBatch(c.env.DB, [insert, ...links.slice(0, LINK_FIRST_BATCH).map(linkQuery)]);
  try {
    for (const part of chunk(links.slice(LINK_FIRST_BATCH), LINK_BATCH)) {
      await runAtomicBatch(c.env.DB, part.map(linkQuery));
    }
  } catch (err) {
    await runAtomicBatch(c.env.DB, [
      db.deleteFrom("billing_invoice_shipments").where("invoice_id", "=", invoice.id).compile(),
      db.deleteFrom("billing_invoices").where("id", "=", invoice.id).compile(),
    ]);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Overview: pending (not yet invoiced) per location + the week's invoices
// ---------------------------------------------------------------------------

billingRoutes.get("/overview", async (c) => {
  const db = getDb(c.env.DB);
  const today = currentCentralDateKey();
  const first = firstBillingWeekEnd();
  const defaultWeek = thursdayOnOrAfter(today) < first ? first : thursdayOnOrAfter(today);
  const requested = c.req.query("week_end");
  const check = validWeekEnd(requested ?? defaultWeek);
  if (!check.ok) return c.json({ error: "INVALID_INPUT", message: check.message }, 400);
  const weekEnd = check.weekEnd;

  let fees;
  try {
    fees = await loadFeeSchedule(db);
  } catch (err) {
    return c.json({ error: "FEES_MISSING", message: err instanceof Error ? err.message : "Smart Charges prices are missing." }, 500);
  }

  const load = await loadBillableOrders(db, weekEnd);
  const byLocation = new Map<string, typeof load.orders>();
  for (const o of load.orders) {
    const code = locationCodeFor(o.contractNumber);
    const list = byLocation.get(code) ?? [];
    list.push(o);
    byLocation.set(code, list);
  }
  const pending = [...byLocation.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, orders]) => ({
      locationCode: code,
      customerName: customerNameFor(code),
      orderCount: orders.length,
      combinedCount: orders.filter((o) => o.isCombined).length,
      urnOnlyCount: orders.filter((o) => o.isUrnOnly).length,
      estimatedTotal: sumLines(buildInvoiceLines(orders, fees)),
    }));

  const invoices = await db
    .selectFrom("billing_invoices")
    .selectAll()
    .where("week_end", "=", weekEnd)
    .where("status", "!=", "VOID")
    .orderBy("location_code")
    .orderBy("created_at")
    .execute();

  const weekOptions: string[] = [];
  for (let w = thursdayOnOrAfter(today) < first ? first : thursdayOnOrAfter(today); w >= first && weekOptions.length < 60; ) {
    weekOptions.push(w);
    const prev = new Date(`${w}T12:00:00Z`);
    prev.setUTCDate(prev.getUTCDate() - 7);
    w = prev.toISOString().slice(0, 10);
  }

  const staleByInvoice = await loadStaleDraftOrders(db, { weekEnd });

  const odooRun = await db
    .selectFrom("job_runs")
    .select(["last_success_at", "last_detail"])
    .where("job_name", "=", ODOO_INVOICE_SYNC_JOB)
    .executeTakeFirst();

  return c.json({
    weekEnd,
    weekStart: weekStartFor(weekEnd),
    weekOptions,
    odooSync: { lastSyncedAt: odooRun?.last_success_at ?? null, lastDetail: odooRun?.last_detail ?? null },
    counter: await currentCounter(db),
    pending,
    invoices: invoices.map((i) => ({ ...summary(i), staleOrderCount: staleByInvoice.get(i.id)?.length ?? 0 })),
    warnings: load.warnings,
  });
});

// ---------------------------------------------------------------------------
// Odoo sync (read-only on Odoo)
// ---------------------------------------------------------------------------

/**
 * "Sync now" for the Billing page: the same read-only Odoo invoice sync as the
 * Invoices page and the every-other-day Cron (worker/lib/odooInvoiceSync.ts). It
 * links each order to the Odoo invoice that bills it and sets Invoice = Yes, so
 * what was invoiced in Odoo stops showing as "Not invoiced". Nothing is written to
 * Odoo; it only changes this app's own tables. Reachable by the Billing profile
 * (`/billing/**` is on its allowlist) and admins.
 */
billingRoutes.post("/odoo-sync", async (c) => {
  const config = odooConfigFromEnv(c.env);
  if (!config) return c.json({ error: "ODOO_NOT_CONFIGURED", message: "Odoo credentials are not set up on this Worker." }, 500);

  const db = getDb(c.env.DB);
  const user = c.get("user");

  // Two ways to get here, one clock (the last successful sync):
  //  - the page checks Odoo by itself every time it opens and passes `max_age_minutes`: if Odoo
  //    was checked that recently it answers `skipped` (no Odoo calls, no audit row);
  //  - the "Sync now" button sends no age: it won't run again until ODOO_SYNC_MIN_INTERVAL_MINUTES
  //    have passed since the last check, and answers 429 with a legend saying how long to wait.
  const body = (await c.req.json().catch(() => ({}))) as { max_age_minutes?: unknown };
  const maxAge = typeof body.max_age_minutes === "number" && body.max_age_minutes > 0 && body.max_age_minutes <= 1440 ? body.max_age_minutes : null;
  const isAuto = maxAge !== null;
  const windowMinutes = maxAge ?? ODOO_SYNC_MIN_INTERVAL_MINUTES;
  const readLast = async () =>
    (await db.selectFrom("job_runs").select("last_success_at").where("job_name", "=", ODOO_INVOICE_SYNC_JOB).executeTakeFirst())?.last_success_at ?? null;
  const respondTooSoon = (cooldown: OdooSyncCooldown, last: string | null, waitedForOtherRun: boolean) => {
    // waitedForOtherRun: the page's data predates that other run, so it must reload.
    if (isAuto) return c.json({ skipped: true, ...(waitedForOtherRun ? { waitedForOtherRun: true } : {}), lastSyncedAt: last });
    c.header("Retry-After", String(cooldown.remainingSeconds));
    return c.json(
      { error: "SYNC_TOO_SOON", message: odooSyncCooldownMessage(cooldown), retryAfterSeconds: cooldown.remainingSeconds, lastSyncedAt: last },
      429,
    );
  };
  const last0 = await readLast();
  const cooldown0 = odooSyncCooldown(last0, windowMinutes);
  if (cooldown0) return respondTooSoon(cooldown0, last0, false);

  // Only one sync at a time. If another one is running (e.g. the page was reloaded while its
  // automatic check was still going), wait for it: when it finishes, Odoo is already checked.
  const lock = await acquireOdooSyncLock(c.env.DB, { waitMs: 90_000 });
  if (!lock.acquired) {
    return c.json({ error: "SYNC_ALREADY_RUNNING", message: "Odoo is already being checked. Wait a minute and try again." }, 409);
  }

  let summary;
  try {
    if (lock.waited) {
      // The run we waited for may have just done the job.
      const last = await readLast();
      const cooldown = odooSyncCooldown(last, windowMinutes);
      if (cooldown) return respondTooSoon(cooldown, last, true);
    }
    summary = await syncOdooInvoices(db, c.env.DB, config);
  } catch (err) {
    if (err instanceof OdooSyncError) {
      await upsertJobRun(db, ODOO_INVOICE_SYNC_JOB, { status: "ERROR", error: err.message });
      return c.json({ error: "ODOO_REQUEST_FAILED", message: err.message, ...err.partial }, 502);
    }
    throw err;
  } finally {
    await releaseOdooSyncLock(c.env.DB);
  }

  await upsertJobRun(db, ODOO_INVOICE_SYNC_JOB, { status: "SUCCESS", detail: odooSyncJobDetail(summary) });
  await recordAudit(db, {
    userId: user.id,
    action: "INVOICES_SYNCED_FROM_ODOO",
    entityType: "INVOICE",
    entityId: null,
    newValues: { ...summary, from: isAuto ? "billing-auto" : "billing" },
    reason: odooSyncAuditReason(summary, isAuto ? "Checked Smart Orders invoices in Odoo automatically (Billing page opened)" : "Synced Smart Orders invoices from Odoo (Billing page)"),
    correlationId: c.get("correlationId"),
  });

  return c.json({ ...summary, lastSyncedAt: new Date().toISOString() });
});

// ---------------------------------------------------------------------------
// Create / read / edit drafts
// ---------------------------------------------------------------------------

/** Draft invoice for one location, from every shipment that location still has to bill. */
billingRoutes.post("/generate", async (c) => {
  const body = await c.req.json().catch(() => null);
  const week = validWeekEnd(body?.week_end);
  if (!week.ok) return c.json({ error: "INVALID_INPUT", message: week.message }, 400);
  const locationCode = validLocation(body?.location_code);
  if (!locationCode) return c.json({ error: "INVALID_INPUT", message: "location_code must be a 4-digit location or GENERAL." }, 400);

  const db = getDb(c.env.DB);
  const user = c.get("user");
  const fees = await loadFeeSchedule(db);
  const load = await loadBillableOrders(db, week.weekEnd, { locationCode });
  if (load.orders.length === 0) {
    return c.json({ error: "NOTHING_TO_BILL", message: "No shipped orders are waiting to be invoiced for that location." }, 409);
  }

  const lines = buildInvoiceLines(load.orders, fees);
  const links = [...load.shipmentIdsByOrder.entries()].flatMap(([orderId, ids]) => ids.map((shipmentId) => ({ shipmentId, orderId })));
  const id = crypto.randomUUID();
  try {
    await insertDraft(c, db, { id, locationCode, weekEnd: week.weekEnd, invoiceDate: week.weekEnd, userId: user.id, lines, orderCount: load.orders.length }, links);
  } catch (err) {
    console.error("billing generate failed", err);
    return c.json({ error: "CONFLICT", message: "Some of these orders were just invoiced by someone else. Refresh and try again." }, 409);
  }

  await recordAudit(db, {
    userId: user.id,
    action: "BILLING_INVOICE_DRAFT_CREATED",
    entityType: "BILLING_INVOICE",
    entityId: id,
    newValues: { locationCode, weekEnd: week.weekEnd, orderCount: load.orders.length, total: sumLines(lines) },
    correlationId: c.get("correlationId"),
  });
  const created = await getInvoice(db, id);
  return c.json(summary(created!), 201);
});

/** An empty draft — for sales that aren't in the app (e.g. the urn-only "Smart Order" invoices). */
billingRoutes.post("/invoices", async (c) => {
  const body = await c.req.json().catch(() => null);
  const week = validWeekEnd(body?.week_end);
  if (!week.ok) return c.json({ error: "INVALID_INPUT", message: week.message }, 400);
  const locationCode = validLocation(body?.location_code);
  if (!locationCode) return c.json({ error: "INVALID_INPUT", message: "location_code must be a 4-digit location or GENERAL." }, 400);

  const db = getDb(c.env.DB);
  const user = c.get("user");
  const id = crypto.randomUUID();
  await insertDraft(c, db, { id, locationCode, weekEnd: week.weekEnd, invoiceDate: week.weekEnd, userId: user.id, lines: [], orderCount: 0 }, []);
  await recordAudit(db, {
    userId: user.id,
    action: "BILLING_INVOICE_DRAFT_CREATED",
    entityType: "BILLING_INVOICE",
    entityId: id,
    newValues: { locationCode, weekEnd: week.weekEnd, blank: true },
    correlationId: c.get("correlationId"),
  });
  return c.json(summary((await getInvoice(db, id))!), 201);
});

billingRoutes.get("/invoices/:id", async (c) => {
  const db = getDb(c.env.DB);
  const inv = await getInvoice(db, c.req.param("id"));
  if (!inv) return c.json({ error: "NOT_FOUND" }, 404);

  const orders = await db
    .selectFrom("billing_invoice_shipments as bs")
    .innerJoin("orders as o", "o.id", "bs.order_id")
    .select(["o.id as orderId", "o.contract_number as contractNumber"])
    .where("bs.invoice_id", "=", inv.id)
    .groupBy(["o.id", "o.contract_number"])
    .orderBy("o.contract_number")
    .execute();

  const stale = (await loadStaleDraftOrders(db, { invoiceId: inv.id })).get(inv.id) ?? [];

  return c.json({
    ...summary(inv),
    notes: inv.notes,
    lines: parseLines(inv.lines_json),
    orders,
    staleOrders: stale,
    staleMessage: stale.length > 0 ? staleDraftMessage(stale) : null,
    voidedAt: inv.voided_at,
    voidReason: inv.void_reason,
    document: BILLING_DOCUMENT,
    presets: manualPresets(await loadFeeSchedule(db)),
  });
});

billingRoutes.patch("/invoices/:id", async (c) => {
  const db = getDb(c.env.DB);
  const inv = await getInvoice(db, c.req.param("id"));
  if (!inv) return c.json({ error: "NOT_FOUND" }, 404);
  if (inv.status !== "DRAFT") return c.json({ error: "NOT_EDITABLE", message: "Only a draft invoice can be edited. Void an issued invoice to correct it." }, 409);

  const body = await c.req.json().catch(() => null);
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };

  if (body?.invoice_date !== undefined) {
    if (!isValidDateKey(body.invoice_date)) return c.json({ error: "INVALID_INPUT", message: "invoice_date must be YYYY-MM-DD." }, 400);
    patch.invoice_date = body.invoice_date;
    patch.due_date = dueDateFor(body.invoice_date);
  }
  if (body?.notes !== undefined) {
    patch.notes = typeof body.notes === "string" && body.notes.trim() ? body.notes.trim().slice(0, 600) : null;
  }
  let lines: InvoiceLine[] | null = null;
  if (body?.lines !== undefined) {
    const normalized = normalizeLines(body.lines);
    if (!normalized.ok) return c.json({ error: "INVALID_INPUT", message: normalized.message }, 400);
    lines = normalized.lines;
    patch.lines_json = JSON.stringify(lines);
    patch.total = sumLines(lines);
  }

  await db.updateTable("billing_invoices").set(patch).where("id", "=", inv.id).where("status", "=", "DRAFT").execute();
  await recordAudit(db, {
    userId: c.get("user").id,
    action: "BILLING_INVOICE_EDITED",
    entityType: "BILLING_INVOICE",
    entityId: inv.id,
    previousValues: { invoiceDate: inv.invoice_date, total: inv.total, lineCount: parseLines(inv.lines_json).length },
    newValues: { invoiceDate: patch.invoice_date ?? inv.invoice_date, total: patch.total ?? inv.total, lineCount: lines ? lines.length : undefined },
    correlationId: c.get("correlationId"),
  });
  return c.json(summary((await getInvoice(db, inv.id))!));
});

/** Recompute a draft from the shipped orders as they are now (discards manual edits to its lines). */
billingRoutes.post("/invoices/:id/rebuild", async (c) => {
  const db = getDb(c.env.DB);
  const inv = await getInvoice(db, c.req.param("id"));
  if (!inv) return c.json({ error: "NOT_FOUND" }, 404);
  if (inv.status !== "DRAFT") return c.json({ error: "NOT_EDITABLE", message: "Only a draft invoice can be rebuilt." }, 409);

  const fees = await loadFeeSchedule(db);
  const load = await loadBillableOrders(db, inv.week_end, { locationCode: inv.location_code, includeInvoiceId: inv.id });
  if (load.orders.length === 0) {
    return c.json({ error: "NOTHING_TO_BILL", message: "No shipped orders are left to bill for this location (orders already marked Invoice = Yes are left out), so there is nothing to rebuild from. Discard this draft." }, 409);
  }
  const lines = buildInvoiceLines(load.orders, fees);
  const links = [...load.shipmentIdsByOrder.entries()].flatMap(([orderId, ids]) => ids.map((shipmentId) => ({ shipmentId, orderId })));
  const linkQuery = (l: { shipmentId: string; orderId: string }) =>
    db.insertInto("billing_invoice_shipments").values({ invoice_id: inv.id, shipment_id: l.shipmentId, order_id: l.orderId }).compile();

  try {
    await runAtomicBatch(c.env.DB, [
      db.deleteFrom("billing_invoice_shipments").where("invoice_id", "=", inv.id).compile(),
      db
        .updateTable("billing_invoices")
        .set({ lines_json: JSON.stringify(lines), total: sumLines(lines), order_count: load.orders.length, updated_at: new Date().toISOString() })
        .where("id", "=", inv.id)
        .where("status", "=", "DRAFT")
        .compile(),
      ...links.slice(0, LINK_FIRST_BATCH).map(linkQuery),
    ]);
    for (const part of chunk(links.slice(LINK_FIRST_BATCH), LINK_BATCH)) await runAtomicBatch(c.env.DB, part.map(linkQuery));
  } catch (err) {
    console.error("billing rebuild failed", err);
    return c.json({ error: "CONFLICT", message: "Could not rebuild this draft (some orders were invoiced elsewhere). Refresh and try again." }, 409);
  }

  await recordAudit(db, {
    userId: c.get("user").id,
    action: "BILLING_INVOICE_REBUILT",
    entityType: "BILLING_INVOICE",
    entityId: inv.id,
    newValues: { orderCount: load.orders.length, total: sumLines(lines) },
    correlationId: c.get("correlationId"),
  });
  return c.json(summary((await getInvoice(db, inv.id))!));
});

/** Take one order off a draft (its lines go too); it goes back to "waiting to be invoiced". */
billingRoutes.post("/invoices/:id/remove-order", async (c) => {
  const db = getDb(c.env.DB);
  const inv = await getInvoice(db, c.req.param("id"));
  if (!inv) return c.json({ error: "NOT_FOUND" }, 404);
  if (inv.status !== "DRAFT") return c.json({ error: "NOT_EDITABLE", message: "Only a draft invoice can be edited." }, 409);
  const body = await c.req.json().catch(() => null);
  const orderId = typeof body?.order_id === "string" ? body.order_id : "";
  const link = await db.selectFrom("billing_invoice_shipments").select("order_id").where("invoice_id", "=", inv.id).where("order_id", "=", orderId).executeTakeFirst();
  if (!link) return c.json({ error: "NOT_FOUND", message: "That order is not on this invoice." }, 404);

  // Its item/handling/PO Box lines go; the summary lines (shipping, combined discount) are
  // recomputed from what is left so the totals stay consistent with the orders.
  const kept = parseLines(inv.lines_json).filter((l) => l.orderId !== orderId);
  const remaining = await db.selectFrom("billing_invoice_shipments").select("order_id").where("invoice_id", "=", inv.id).where("order_id", "!=", orderId).execute();
  const remainingOrders = new Set(remaining.map((r) => r.order_id)).size;
  const note = "Shipping / Combined Shipments Discount lines were not recalculated — review them or click Rebuild.";
  await runAtomicBatch(c.env.DB, [
    db.deleteFrom("billing_invoice_shipments").where("invoice_id", "=", inv.id).where("order_id", "=", orderId).compile(),
    db
      .updateTable("billing_invoices")
      .set({ lines_json: JSON.stringify(kept), total: sumLines(kept), order_count: remainingOrders, updated_at: new Date().toISOString() })
      .where("id", "=", inv.id)
      .compile(),
  ]);
  await recordAudit(db, {
    userId: c.get("user").id,
    action: "BILLING_INVOICE_ORDER_REMOVED",
    entityType: "BILLING_INVOICE",
    entityId: inv.id,
    newValues: { orderId },
    correlationId: c.get("correlationId"),
  });
  return c.json({ ...summary((await getInvoice(db, inv.id))!), note });
});

billingRoutes.delete("/invoices/:id", async (c) => {
  const db = getDb(c.env.DB);
  const inv = await getInvoice(db, c.req.param("id"));
  if (!inv) return c.json({ error: "NOT_FOUND" }, 404);
  if (inv.status !== "DRAFT") return c.json({ error: "NOT_EDITABLE", message: "Only a draft can be discarded. Void an issued invoice instead." }, 409);
  await runAtomicBatch(c.env.DB, [
    db.deleteFrom("billing_invoice_shipments").where("invoice_id", "=", inv.id).compile(),
    db.deleteFrom("billing_invoices").where("id", "=", inv.id).where("status", "=", "DRAFT").compile(),
  ]);
  await recordAudit(db, {
    userId: c.get("user").id,
    action: "BILLING_INVOICE_DRAFT_DISCARDED",
    entityType: "BILLING_INVOICE",
    entityId: inv.id,
    previousValues: { locationCode: inv.location_code, weekEnd: inv.week_end, total: inv.total },
    correlationId: c.get("correlationId"),
  });
  return c.json({ discarded: true });
});

// ---------------------------------------------------------------------------
// Issue / void
// ---------------------------------------------------------------------------

type IssueResult = { ok: true; invoiceNumber: string } | { ok: false; status: 404 | 409; error: string; message: string };

/** Number and lock a draft. The number and the counter move together in one atomic batch, so numbers are gapless. */
async function issueInvoice(
  c: Context<AppEnv>,
  db: Kysely<Database>,
  invoiceId: string,
  correlationId: string | undefined,
): Promise<IssueResult> {
  const inv = await getInvoice(db, invoiceId);
  if (!inv) return { ok: false, status: 404, error: "NOT_FOUND", message: "Invoice not found." };
  if (inv.status !== "DRAFT") return { ok: false, status: 409, error: "NOT_EDITABLE", message: "Only a draft can be issued." };
  const lines = parseLines(inv.lines_json);
  if (lines.length === 0) return { ok: false, status: 409, error: "EMPTY_INVOICE", message: "This invoice has no lines." };

  // A draft can go stale: after it was made, Odoo (or staff) may have marked some of its orders
  // Invoice = Yes. Issuing it now would bill them twice, so it is refused until it is rebuilt.
  const alreadyInvoiced = (await loadStaleDraftOrders(db, { invoiceId: inv.id })).get(inv.id) ?? [];
  if (alreadyInvoiced.length > 0) {
    return { ok: false, status: 409, error: "ORDERS_ALREADY_INVOICED", message: staleDraftMessage(alreadyInvoiced) };
  }

  const userId = c.get("user").id;
  const year = Number(currentCentralDateKey().slice(0, 4));
  const stamp = new Date().toISOString();
  try {
    await runAtomicBatch(c.env.DB, [
      sql`INSERT OR IGNORE INTO billing_counters (year, next_number) VALUES (${year}, 1)`.compile(db),
      sql`UPDATE billing_invoices
          SET invoice_number = ${INVOICE_NUMBER_PREFIX} || '/' || ${String(year)} || '/' || printf('%05d', (SELECT next_number FROM billing_counters WHERE year = ${year})),
              status = 'ISSUED', issued_by = ${userId}, issued_at = ${stamp}, updated_at = ${stamp}
          WHERE id = ${inv.id} AND status = 'DRAFT'
            AND NOT EXISTS (SELECT 1 FROM billing_invoice_shipments bs JOIN orders o ON o.id = bs.order_id
                            WHERE bs.invoice_id = ${inv.id} AND o.invoice_sent = 'YES')`.compile(db),
      sql`UPDATE billing_counters SET next_number = next_number + 1
          WHERE year = ${year} AND EXISTS (SELECT 1 FROM billing_invoices WHERE id = ${inv.id} AND issued_at = ${stamp})`.compile(db),
      sql`UPDATE orders SET invoice_sent = 'YES'
          WHERE EXISTS (SELECT 1 FROM billing_invoice_shipments bs WHERE bs.order_id = orders.id AND bs.invoice_id = ${inv.id})
            AND EXISTS (SELECT 1 FROM billing_invoices WHERE id = ${inv.id} AND issued_at = ${stamp})`.compile(db),
    ]);
  } catch (err) {
    console.error("billing issue failed", err);
    return { ok: false, status: 409, error: "NUMBER_IN_USE", message: "That invoice number is already taken. Ask an admin to check the invoice-number counter." };
  }

  const issued = await getInvoice(db, inv.id);
  if (!issued || issued.status !== "ISSUED" || !issued.invoice_number) {
    return { ok: false, status: 409, error: "NOT_EDITABLE", message: "Someone else issued or changed this invoice. Refresh and check it." };
  }
  await recordAudit(db, {
    userId,
    action: "BILLING_INVOICE_ISSUED",
    entityType: "BILLING_INVOICE",
    entityId: inv.id,
    newValues: { invoiceNumber: issued.invoice_number, total: issued.total, locationCode: issued.location_code, weekEnd: issued.week_end, orderCount: issued.order_count },
    correlationId,
  });
  // The invoice is already issued: a problem storing its urn price must not report it as failed.
  await saveUrnPrices(
    db,
    c.env.DB,
    urnPriceByDay(lines.filter((l) => l.productLabel === "Urn").map((l) => ({ text: l.description, quantity: l.quantity, unitPrice: l.unitPrice }))),
  ).catch((err) => console.error("could not store the urn price of an issued invoice", err));
  return { ok: true, invoiceNumber: issued.invoice_number };
}

billingRoutes.post("/invoices/:id/issue", async (c) => {
  const db = getDb(c.env.DB);
  const result = await issueInvoice(c, db, c.req.param("id"), c.get("correlationId"));
  if (!result.ok) return c.json({ error: result.error, message: result.message }, result.status);
  return c.json({ invoiceNumber: result.invoiceNumber });
});

/** Issue every draft of a week, in location order, so numbers run in the same order as the locations. */
billingRoutes.post("/issue-all", async (c) => {
  const body = await c.req.json().catch(() => null);
  const week = validWeekEnd(body?.week_end);
  if (!week.ok) return c.json({ error: "INVALID_INPUT", message: week.message }, 400);
  const db = getDb(c.env.DB);
  const drafts = await db
    .selectFrom("billing_invoices")
    .select(["id", "location_code", "customer_name"])
    .where("week_end", "=", week.weekEnd)
    .where("status", "=", "DRAFT")
    .orderBy("location_code")
    .orderBy("created_at")
    .execute();
  const issued: Array<{ customerName: string; invoiceNumber: string }> = [];
  const skipped: Array<{ customerName: string; message: string }> = [];
  for (const d of drafts) {
    const r = await issueInvoice(c, db, d.id, c.get("correlationId"));
    if (r.ok) issued.push({ customerName: d.customer_name, invoiceNumber: r.invoiceNumber });
    else skipped.push({ customerName: d.customer_name, message: r.message });
  }
  return c.json({ issued, skipped });
});

billingRoutes.post("/invoices/:id/void", async (c) => {
  const db = getDb(c.env.DB);
  const inv = await getInvoice(db, c.req.param("id"));
  if (!inv) return c.json({ error: "NOT_FOUND" }, 404);
  if (inv.status !== "ISSUED") return c.json({ error: "NOT_EDITABLE", message: "Only an issued invoice can be voided (discard a draft instead)." }, 409);
  const body = await c.req.json().catch(() => null);
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (!reason) return c.json({ error: "INVALID_INPUT", message: "A reason is required to void an invoice." }, 400);

  const user = c.get("user");
  const stamp = new Date().toISOString();
  // The orders' "Invoice" flag is cleared before the links that identify them are removed.
  await runAtomicBatch(c.env.DB, [
    sql`UPDATE orders SET invoice_sent = NULL
        WHERE EXISTS (SELECT 1 FROM billing_invoice_shipments bs WHERE bs.order_id = orders.id AND bs.invoice_id = ${inv.id})`.compile(db),
    db.deleteFrom("billing_invoice_shipments").where("invoice_id", "=", inv.id).compile(),
    db
      .updateTable("billing_invoices")
      .set({ status: "VOID", voided_by: user.id, voided_at: stamp, void_reason: reason, updated_at: stamp })
      .where("id", "=", inv.id)
      .where("status", "=", "ISSUED")
      .compile(),
  ]);
  await recordAudit(db, {
    userId: user.id,
    action: "BILLING_INVOICE_VOIDED",
    entityType: "BILLING_INVOICE",
    entityId: inv.id,
    previousValues: { invoiceNumber: inv.invoice_number, total: inv.total },
    reason,
    correlationId: c.get("correlationId"),
  });
  return c.json({ voided: true });
});

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

function contentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7E]/g, "_").replace(/"/g, "'");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

billingRoutes.get("/invoices/:id/pdf", async (c) => {
  const db = getDb(c.env.DB);
  const inv = await getInvoice(db, c.req.param("id"));
  if (!inv) return c.json({ error: "NOT_FOUND" }, 404);
  const input = toPdfInput(inv);
  const bytes = await renderInvoicePdf(input);
  return new Response(bytes, {
    headers: { "Content-Type": "application/pdf", "Content-Disposition": contentDisposition(invoicePdfFileName(input)), "Cache-Control": "no-store" },
  });
});

/** One ZIP with the PDF of every issued invoice of the week (a single download, so a browser can't block it). */
billingRoutes.get("/pdf-zip", async (c) => {
  const week = validWeekEnd(c.req.query("week_end"));
  if (!week.ok) return c.json({ error: "INVALID_INPUT", message: week.message }, 400);
  const db = getDb(c.env.DB);
  const invoices = await db
    .selectFrom("billing_invoices")
    .selectAll()
    .where("week_end", "=", week.weekEnd)
    .where("status", "=", "ISSUED")
    .orderBy("invoice_number")
    .execute();
  if (invoices.length === 0) return c.json({ error: "NOTHING_TO_EXPORT", message: "No issued invoices for that week yet." }, 404);

  const files: Record<string, Uint8Array> = {};
  for (const inv of invoices) {
    const input = toPdfInput(inv);
    files[invoicePdfFileName(input)] = await renderInvoicePdf(input);
  }
  const zip = zipSync(files, { level: 0 });
  return new Response(zip, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": contentDisposition(`Invoices_week_ending_${week.weekEnd}.zip`),
      "Cache-Control": "no-store",
    },
  });
});

// ---------------------------------------------------------------------------
// Invoice-number counter (admin)
// ---------------------------------------------------------------------------

billingRoutes.patch("/counter", requireRole("ADMIN"), async (c) => {
  const body = await c.req.json().catch(() => null);
  const next = Number(body?.next_number);
  if (!Number.isInteger(next) || next < 1 || next > 99999) {
    return c.json({ error: "INVALID_INPUT", message: "next_number must be a whole number between 1 and 99999." }, 400);
  }
  const db = getDb(c.env.DB);
  const before = await currentCounter(db);
  await sql`INSERT INTO billing_counters (year, next_number) VALUES (${before.year}, ${next})
            ON CONFLICT(year) DO UPDATE SET next_number = excluded.next_number`.execute(db);
  await recordAudit(db, {
    userId: c.get("user").id,
    action: "BILLING_COUNTER_CHANGED",
    entityType: "BILLING_INVOICE",
    previousValues: { year: before.year, nextNumber: before.nextNumber },
    newValues: { year: before.year, nextNumber: next },
    correlationId: c.get("correlationId"),
  });
  return c.json(await currentCounter(db));
});
