import { Hono } from "hono";
import { getDb } from "../db/client";
import { recordAudit } from "../lib/audit";
import { requireAuth, type AppEnv } from "../middleware/auth";
import { listSmartOrdersInvoices, countSmartOrdersInvoices, getOdooUid, OdooError, type OdooConfig } from "../lib/odoo";
import { getProductLinesForCategory } from "../lib/bulkShippingReport";
import { matchInvoiceByLineItems, suggestInvoiceMatchByAmount, type CandidateOrder, type MatchConfidence } from "../lib/invoiceMatching";
import { runAtomicBatch, chunk } from "../db/batch";
import { shipToName } from "./shipmentsDashboard";
import type { OrderCategory } from "../db/types";

export const invoicesRoutes = new Hono<AppEnv>();
invoicesRoutes.use("*", requireAuth);

const LIST_LIMIT = 500;

// Odoo's own per-page cap for this sync — unrelated to the D1 fix below,
// this only bounds how many rows one search_read/line-read pair covers.
const ODOO_PAGE_SIZE = 500;
const MAX_PAGES = 15; // 7,500 rows of headroom above the real ~4,490 count

// Real bug found 2026-09-07 (after the 2026-09-04 re-authentication fix
// still wasn't enough): the loop did 2-3 sequential D1 round trips PER
// INVOICE — a Tier-1 order lookup and/or a fresh 2000-row Tier-2
// candidates re-fetch, an existing-invoice-by-odoo-id check, then an
// insert/update. For the real ~4,490-invoice volume that's 9,000-13,000+
// D1 round trips inside one Worker invocation — well past Cloudflare's
// 10,000-subrequest-per-invocation ceiling (confirmed against current
// docs: D1 queries count against the exact same budget as fetch() calls,
// there's no separate D1-specific allowance). This surfaced as a generic
// thrown error (this route's own "Could not reach Odoo." fallback label
// for any non-OdooError exception) landing consistently around row
// ~3,400-3,500 regardless of Odoo page size (200 or 500) or how many Odoo
// calls that page size implied — the tell that it scaled with rows
// *processed*, not Odoo round trips, which is what pointed here instead
// of at Odoo/network flakiness. Confirmed by reproducing locally (D1 has
// no such limit outside real Cloudflare infrastructure — same "wrangler
// dev doesn't enforce this" blind spot already hit twice before in this
// project, for the PBKDF2 iteration cap and the 10ms CPU limit): the full
// 4,490-invoice sync completed cleanly and fast against local D1 both
// before and after this fix, so local success alone was never going to
// catch this class of bug.
//
// Fixed by loading the two things every invoice needs to check ONCE, up
// front (every local order, every existing invoice row — both comfortably
// small tables, unrelated to the ~62,000 unrelated Odoo records this sync
// never fetches), matching entirely in memory, and flushing writes in
// small atomic sub-batches via runAtomicBatch — the same "batch, don't
// loop" pattern already used for CET/Masterlist imports elsewhere in this
// app. A full sync's D1 call count drops from 9,000+ to roughly
// 2 + invoiceCount/30, comfortably under the subrequest ceiling regardless
// of how large "Smart Orders" ever grows.
const SYNC_SUBBATCH_ROWS = 30;

function odooConfig(env: { ODOO_URL?: string; ODOO_DB?: string; ODOO_USERNAME?: string; ODOO_API_KEY?: string }): OdooConfig | null {
  if (!env.ODOO_URL || !env.ODOO_DB || !env.ODOO_USERNAME || !env.ODOO_API_KEY) return null;
  return { url: env.ODOO_URL, db: env.ODOO_DB, username: env.ODOO_USERNAME, apiKey: env.ODOO_API_KEY };
}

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

interface PendingWrite {
  odooId: number;
  existingId: string | null;
  invoiceNumber: string;
  contractNumber: string | null;
  orderId: string | null;
  invoiceDate: string | null;
  amount: number;
  matchConfidence: MatchConfidence;
}

/**
 * Pulls this app's own "Smart Orders" invoices from Odoo (never the
 * ~62,000 unrelated general-retail records sharing the same account — see
 * listSmartOrdersInvoices), upserts them by odoo_record_id, and attempts
 * Tier-1 (reliable line-item parse) then Tier-2 (best-effort amount+name
 * suggestion) matching for anything not already CONFIRMED. Every result
 * stays editable afterward via PATCH /:id — this endpoint never produces a
 * final, unchangeable answer.
 */
invoicesRoutes.post("/sync", async (c) => {
  const config = odooConfig(c.env);
  if (!config) return c.json({ error: "ODOO_NOT_CONFIGURED", message: "Odoo credentials are not set up on this Worker." }, 500);

  const db = getDb(c.env.DB);
  const user = c.get("user");

  // Real per-order price for a clean Tier-2 n=1 check — read from the
  // editable smart_charges table (worker/lib/bulkShippingReport.ts),
  // never hardcoded, so this stays correct if prices change.
  const [smartLines, legacyLines] = await Promise.all([getProductLinesForCategory(db, "SMART"), getProductLinesForCategory(db, "LEGACY")]);
  const sum = (lines: { quantity: number; unitPrice: number }[]) => lines.reduce((t, l) => t + l.quantity * l.unitPrice, 0);
  const pricePerOrderByCategory: Partial<Record<OrderCategory, number>> = { SMART: sum(smartLines), LEGACY: sum(legacyLines) };

  // Everything every invoice needs to check, loaded once (see the fix note
  // above) — never re-queried inside the per-invoice loop below.
  const localOrders: CandidateOrder[] = await db
    .selectFrom("orders")
    .select(["id", "contract_number", "category", "purchaser_name", "shipping_recipient_name", "shipping_recipient_source", "beneficiary_last_name"])
    .where("deleted_at", "is", null)
    .execute();
  const ordersByContract = new Map<string, CandidateOrder>();
  for (const o of localOrders) if (o.contract_number) ordersByContract.set(o.contract_number, o);

  const existingInvoices = await db.selectFrom("invoices").select(["id", "odoo_record_id", "order_id", "match_confidence"]).execute();
  const existingByOdooId = new Map<number, { id: string; matchConfidence: string | null }>();
  const invoicedOrderIds = new Set<string>();
  for (const inv of existingInvoices) {
    if (inv.odoo_record_id != null) existingByOdooId.set(inv.odoo_record_id, { id: inv.id, matchConfidence: inv.match_confidence });
    if (inv.order_id) invoicedOrderIds.add(inv.order_id);
  }

  let created = 0;
  let updated = 0;
  let needsReview = 0;
  let offset = 0;
  let pages = 0;
  let totalChecked = 0;
  const pendingWrites: PendingWrite[] = [];

  try {
    // One authenticate call for the entire sync (see the fix note in
    // odoo.ts) and one total count, both reused across every page —
    // previously each page redid both, ~doubling and then some the real
    // number of Odoo round trips a full sync needed.
    const uid = await getOdooUid(config);
    const total = await countSmartOrdersInvoices(config, uid);

    for (; pages < MAX_PAGES && offset < total; pages++) {
      const { invoices } = await listSmartOrdersInvoices(config, uid, { limit: ODOO_PAGE_SIZE, offset });
      if (invoices.length === 0) break;
      totalChecked += invoices.length;

      for (const inv of invoices) {
        const existing = existingByOdooId.get(inv.id);

        // A human's own manual edit (CONFIRMED, set via PATCH /:id) is
        // never overwritten by a re-sync — that's the whole point of the
        // editable field being the safety net.
        if (existing && existing.matchConfidence === "CONFIRMED") continue;

        const lineNames = inv.lines.map((l) => l.name);
        let result = matchInvoiceByLineItems(lineNames, ordersByContract);
        if (!result.contractNumber) {
          // Tier 2: real Combined-invoice shape (no single parseable
          // number) — try amount + name against orders that don't already
          // have an invoice linked *as of this point in the sync*, so two
          // ambiguous invoices in the same run can never both claim the
          // same order (invoicedOrderIds grows below as matches are made).
          const candidates = localOrders.filter((o) => !invoicedOrderIds.has(o.id));
          result = suggestInvoiceMatchByAmount({ amountTotal: inv.amountTotal, partnerName: inv.partnerName }, candidates, pricePerOrderByCategory);
        }

        if (result.orderId) invoicedOrderIds.add(result.orderId);
        if (result.matchConfidence !== "CONFIRMED") needsReview += 1;
        if (existing) updated += 1;
        else created += 1;

        pendingWrites.push({
          odooId: inv.id,
          existingId: existing?.id ?? null,
          invoiceNumber: inv.name,
          contractNumber: result.contractNumber,
          orderId: result.orderId,
          invoiceDate: inv.invoiceDate,
          amount: inv.amountTotal,
          matchConfidence: result.matchConfidence,
        });
      }

      if (offset + invoices.length >= total) break;
      offset += ODOO_PAGE_SIZE;
    }

    // All matching happens in memory above — writes are flushed here, in
    // small atomic sub-batches (see SYNC_SUBBATCH_ROWS), instead of one D1
    // round trip per invoice.
    for (const group of chunk(pendingWrites, SYNC_SUBBATCH_ROWS)) {
      const queries = group.map((w) =>
        w.existingId
          ? db
              .updateTable("invoices")
              .set({
                invoice_number: w.invoiceNumber,
                contract_number: w.contractNumber,
                order_id: w.orderId,
                invoice_date: w.invoiceDate,
                amount: w.amount,
                match_confidence: w.matchConfidence,
              })
              .where("id", "=", w.existingId)
              .compile()
          : db
              .insertInto("invoices")
              .values({
                id: crypto.randomUUID(),
                invoice_number: w.invoiceNumber,
                contract_number: w.contractNumber,
                order_id: w.orderId,
                invoice_date: w.invoiceDate,
                amount: w.amount,
                odoo_record_id: w.odooId,
                match_confidence: w.matchConfidence,
                reconciliation_status: "PENDING",
              })
              .compile(),
      );
      await runAtomicBatch(c.env.DB, queries);
    }
  } catch (err) {
    // Logged (not just returned) because the generic label below has twice
    // now turned out to mean something other than an actual Odoo
    // connectivity problem (see the fix note above) — wrangler tail can't
    // surface the real cause of a *caught* exception without this.
    console.error("[invoices/sync] failed after checking", totalChecked, "invoice(s):", err);
    const message = err instanceof OdooError ? err.message : err instanceof Error ? err.message : "Could not reach Odoo.";
    return c.json({ error: "ODOO_REQUEST_FAILED", message, checked: totalChecked, created, updated, needsReview }, 502);
  }

  await recordAudit(db, {
    userId: user.id,
    action: "INVOICES_SYNCED_FROM_ODOO",
    entityType: "INVOICE",
    entityId: null,
    newValues: { checked: totalChecked, created, updated, needsReview },
    reason: `Synced Smart Orders invoices from Odoo — checked ${totalChecked}, ${created} new, ${updated} updated, ${needsReview} need manual review.`,
    correlationId: c.get("correlationId"),
  });

  return c.json({
    checked: totalChecked,
    created,
    updated,
    needsReview,
    pageLimitReached: pages >= MAX_PAGES,
  });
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
