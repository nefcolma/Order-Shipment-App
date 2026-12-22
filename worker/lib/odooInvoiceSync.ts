import type { Kysely } from "kysely";
import type { Database, OrderCategory } from "../db/types";
import { listSmartOrdersInvoices, countSmartOrdersInvoices, getOdooUid, OdooError, type OdooConfig } from "./odoo";
import { getProductLinesForCategory } from "./bulkShippingReport";
import {
  matchInvoiceByLineItems,
  suggestInvoiceMatchByAmount,
  extractContractNumbers,
  type CandidateOrder,
  type MatchConfidence,
} from "./invoiceMatching";
import { runAtomicBatch, chunk } from "../db/batch";
import { urnPriceByDay, type BilledUrnLine } from "./urnPrices";
import { saveUrnPrices } from "./urnPriceStore";

/**
 * The read-only Odoo invoice sync, shared by the Invoices page's "Sync now"
 * button (worker/routes/invoices.ts) and the every-other-day scheduled run
 * (worker/jobs/odooInvoiceSync.ts) so the two can never drift apart.
 *
 * Pulls this app's own "Smart Orders" invoices from Odoo (never the ~62,000
 * unrelated general-retail records sharing the same account — see
 * listSmartOrdersInvoices), upserts them by odoo_record_id, links every order an
 * invoice bills (odoo_invoice_orders), sets Invoice = Yes on those orders, and
 * attempts Tier-1 (reliable line-item parse) then Tier-2 (best-effort
 * amount+name suggestion) single-order matching for anything not already
 * CONFIRMED. Every result stays editable afterward via PATCH /invoices/:id.
 */

// The urn in Odoo's catalog; its billed price per ship day feeds the rebate (worker/lib/urnPrices.ts).
const URN_PRODUCT_PREFIX = "[18570]";

// Odoo's own per-page cap for this sync — unrelated to the D1 fix below,
// this only bounds how many rows one search_read/line-read pair covers.
const ODOO_PAGE_SIZE = 500;
const MAX_PAGES = 15; // 7,500 rows of headroom above the real ~4,500 count

// Real bug found 2026-09-07 (after the 2026-09-04 re-authentication fix
// still wasn't enough): the loop did 2-3 sequential D1 round trips PER
// INVOICE — a Tier-1 order lookup and/or a fresh 2000-row Tier-2
// candidates re-fetch, an existing-invoice-by-odoo-id check, then an
// insert/update. For the real ~4,490-invoice volume that's 9,000-13,000+
// D1 round trips inside one Worker invocation — well past Cloudflare's
// 10,000-subrequest-per-invocation ceiling (D1 queries count against the
// exact same budget as fetch() calls). It surfaced as a generic thrown error
// landing consistently around row ~3,400-3,500 regardless of Odoo page size —
// the tell that it scaled with rows *processed*, not Odoo round trips.
// `wrangler dev` does not enforce that ceiling, so local success alone never
// caught it (same blind spot as the PBKDF2 and 10 ms CPU limits).
//
// Fixed by loading the things every invoice needs to check ONCE, up front
// (every local order, every existing invoice and link row), matching entirely
// in memory, and flushing writes in small atomic sub-batches via
// runAtomicBatch — the "batch, don't loop" pattern used for CET/Masterlist
// imports. A full sync's D1 call count is roughly 4 + invoiceCount/30 +
// newLinks/50, comfortably under the ceiling however large "Smart Orders" grows.
const SYNC_SUBBATCH_ROWS = 30;
// Link rows are small (7 bound values each), so a bigger group is fine.
const LINK_SUBBATCH_ROWS = 50;

export function odooConfigFromEnv(env: { ODOO_URL?: string; ODOO_DB?: string; ODOO_USERNAME?: string; ODOO_API_KEY?: string }): OdooConfig | null {
  if (!env.ODOO_URL || !env.ODOO_DB || !env.ODOO_USERNAME || !env.ODOO_API_KEY) return null;
  return { url: env.ODOO_URL, db: env.ODOO_DB, username: env.ODOO_USERNAME, apiKey: env.ODOO_API_KEY };
}

/** One (Odoo invoice, order) link found in an invoice's line names — see migrations/0024_odoo_invoice_orders.sql. */
interface PendingLink {
  odooInvoiceId: number;
  orderId: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  contractNumber: string;
}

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

export interface OdooSyncSummary {
  checked: number;
  created: number;
  /** Existing invoice rows whose data actually changed (unchanged rows are not rewritten). */
  updated: number;
  needsReview: number;
  orderLinks: number;
  flaggedYes: number;
  pageLimitReached: boolean;
}

/** Thrown when Odoo (or the database) fails part-way; `partial` carries what was counted so far. */
export class OdooSyncError extends Error {
  constructor(
    message: string,
    readonly partial: Pick<OdooSyncSummary, "checked" | "created" | "updated" | "needsReview">,
  ) {
    super(message);
  }
}

export async function syncOdooInvoices(db: Kysely<Database>, d1: D1Database, config: OdooConfig): Promise<OdooSyncSummary> {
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

  const existingInvoices = await db
    .selectFrom("invoices")
    .select(["id", "odoo_record_id", "order_id", "match_confidence", "invoice_number", "contract_number", "invoice_date", "amount"])
    .execute();
  const existingByOdooId = new Map<number, (typeof existingInvoices)[number]>();
  const invoicedOrderIds = new Set<string>();
  for (const inv of existingInvoices) {
    if (inv.odoo_record_id != null) existingByOdooId.set(inv.odoo_record_id, inv);
    if (inv.order_id) invoicedOrderIds.add(inv.order_id);
  }

  // Existing (invoice, order) links, loaded once like everything else above, so a
  // re-sync only writes the links that are new or whose invoice number/date changed.
  const existingLinks = await db
    .selectFrom("odoo_invoice_orders")
    .select(["odoo_invoice_id", "order_id", "invoice_number", "invoice_date"])
    .execute();
  const existingLinkByKey = new Map(existingLinks.map((l) => [`${l.odoo_invoice_id}|${l.order_id}`, l]));
  const pendingLinks: PendingLink[] = [];

  let created = 0;
  let updated = 0;
  let needsReview = 0;
  let offset = 0;
  let pages = 0;
  let totalChecked = 0;
  let flaggedYes = 0;
  const pendingWrites: PendingWrite[] = [];
  const urnLines: BilledUrnLine[] = [];

  try {
    // One authenticate call for the entire sync and one total count, both
    // reused across every page.
    const uid = await getOdooUid(config);
    const total = await countSmartOrdersInvoices(config, uid);

    for (; pages < MAX_PAGES && offset < total; pages++) {
      const { invoices } = await listSmartOrdersInvoices(config, uid, { limit: ODOO_PAGE_SIZE, offset });
      if (invoices.length === 0) break;
      totalChecked += invoices.length;

      for (const inv of invoices) {
        const existing = existingByOdooId.get(inv.id);
        for (const l of inv.lines) {
          if (l.product?.startsWith(URN_PRODUCT_PREFIX)) urnLines.push({ text: l.name, quantity: l.quantity, unitPrice: l.unitPrice });
        }

        // Every order this invoice bills (a weekly per-location invoice bills
        // dozens), whatever the match below decides about the invoice row itself.
        const billedContractNumbers = extractContractNumbers(inv.lines.map((l) => l.name));
        for (const contractNumber of billedContractNumbers) {
          const order = ordersByContract.get(contractNumber);
          if (!order) continue;
          const known = existingLinkByKey.get(`${inv.id}|${order.id}`);
          if (known && known.invoice_number === inv.name && known.invoice_date === inv.invoiceDate) continue;
          pendingLinks.push({ odooInvoiceId: inv.id, orderId: order.id, invoiceNumber: inv.name, invoiceDate: inv.invoiceDate, contractNumber });
        }

        // A human's own manual edit (CONFIRMED, set via PATCH /invoices/:id) is
        // never overwritten by a re-sync — that's the whole point of the
        // editable field being the safety net.
        if (existing && existing.match_confidence === "CONFIRMED") continue;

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
        // A multi-order (weekly) invoice has no single order to confirm, but it is not
        // "unresolved" either: every order it bills is linked by its line names.
        if (result.matchConfidence !== "CONFIRMED" && billedContractNumbers.length < 2) needsReview += 1;

        if (existing) {
          const unchanged =
            existing.invoice_number === inv.name &&
            existing.contract_number === result.contractNumber &&
            existing.order_id === result.orderId &&
            existing.invoice_date === inv.invoiceDate &&
            existing.amount === inv.amountTotal &&
            existing.match_confidence === result.matchConfidence;
          if (unchanged) continue; // nothing to write — keeps the scheduled run cheap
          updated += 1;
        } else {
          created += 1;
        }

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
      await runAtomicBatch(d1, queries);
    }

    // Links, then the Invoice flag. Upserts, so a re-run (or a run that died
    // part-way) just continues.
    for (const group of chunk(pendingLinks, LINK_SUBBATCH_ROWS)) {
      const queries = group.map((l) =>
        db
          .insertInto("odoo_invoice_orders")
          .values({
            odoo_invoice_id: l.odooInvoiceId,
            order_id: l.orderId,
            invoice_number: l.invoiceNumber,
            invoice_date: l.invoiceDate,
            contract_number: l.contractNumber,
          })
          .onConflict((oc) => oc.columns(["odoo_invoice_id", "order_id"]).doUpdateSet({ invoice_number: l.invoiceNumber, invoice_date: l.invoiceDate }))
          .compile(),
      );
      await runAtomicBatch(d1, queries);
    }
    await saveUrnPrices(db, d1, urnPriceByDay(urnLines));

    // An order that appears on a posted Odoo invoice has been invoiced: set the
    // Shipped tab's Invoice box to Yes wherever it isn't already (blank or No).
    // One statement with no bound ids, so the number of orders never matters.
    const flagged = await db
      .updateTable("orders")
      .set({ invoice_sent: "YES", updated_at: new Date().toISOString() })
      .where("deleted_at", "is", null)
      .where((eb) => eb.or([eb("invoice_sent", "is", null), eb("invoice_sent", "!=", "YES")]))
      .where((eb) => eb.exists(eb.selectFrom("odoo_invoice_orders").select("odoo_invoice_orders.order_id").whereRef("odoo_invoice_orders.order_id", "=", "orders.id")))
      .executeTakeFirst();
    flaggedYes = Number(flagged.numUpdatedRows ?? 0);
  } catch (err) {
    // Logged (not just returned) because a generic label has twice turned out to
    // mean something other than an actual Odoo connectivity problem — wrangler
    // tail can't surface the real cause of a *caught* exception without this.
    console.error("[odoo invoice sync] failed after checking", totalChecked, "invoice(s):", err);
    const message = err instanceof OdooError ? err.message : err instanceof Error ? err.message : "Could not reach Odoo.";
    throw new OdooSyncError(message, { checked: totalChecked, created, updated, needsReview });
  }

  return { checked: totalChecked, created, updated, needsReview, orderLinks: pendingLinks.length, flaggedYes, pageLimitReached: pages >= MAX_PAGES };
}

/** `job_runs` name shared by the scheduled run and the manual buttons, so "last synced" reflects whichever ran last. */
export const ODOO_INVOICE_SYNC_JOB = "odoo_invoice_sync";

/** One-line result stored in `job_runs.last_detail` and shown as "Odoo invoices last synced". */
export function odooSyncJobDetail(s: OdooSyncSummary): string {
  return `Checked ${s.checked} Odoo invoice(s) — ${s.orderLinks} new order link(s), Invoice set to Yes on ${s.flaggedYes} order(s).`;
}

export function odooSyncAuditReason(s: OdooSyncSummary, prefix: string): string {
  return `${prefix} — checked ${s.checked}, ${s.created} new, ${s.updated} changed, ${s.needsReview} need manual review; linked ${s.orderLinks} order(s) to their invoice and set Invoice = Yes on ${s.flaggedYes}.`;
}
