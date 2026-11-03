import { Hono } from "hono";
import type { Kysely } from "kysely";
import { zipSync } from "fflate";
import { getDb } from "../db/client";
import { runAtomicBatch } from "../db/batch";
import { uploadFile, downloadFile, sha256Hex, buildStorageKey } from "../lib/storage";
import { recordAudit } from "../lib/audit";
import { currentCentralDateKey, zonedMidnightToUtc, CENTRAL_TZ } from "../lib/centralTime";
import { buildBulkShippingWorkbookBuffer, getProductLinesForCategory } from "../lib/bulkShippingReport";
import { groupOrdersForShipping } from "../lib/shipmentGrouping";
import { applyApprovedOrderSelection } from "../lib/shippingBatchSelection";
import type { Database, Order, OrderCategory, ReportTemplateKey } from "../db/types";
import { requireAuth, requireRole, type AppEnv } from "../middleware/auth";
// Same cross-route-file import pattern already used by orders.ts's
// detect-grouping endpoint — one shared name-formatting function so the
// preview list below can never show a different name than the rest of the
// app would for the same order.
import { shipToName } from "./shipmentsDashboard";

export const shippingBatchesRoutes = new Hono<AppEnv>();
shippingBatchesRoutes.use("*", requireAuth);

// 2026-09-15: real bulk-shipping reports moved from .xlsx to the older .xls
// (BIFF8) format — Odoo, where these files get imported, can't read the
// newer OOXML container (see reportEngine.ts's buildWorkbookBufferFromAoa).
const XLS_CONTENT_TYPE = "application/vnd.ms-excel";
const CATEGORIES: OrderCategory[] = ["SMART", "LEGACY"];
const ALL_TEMPLATE_KEYS: ReportTemplateKey[] = [
  "SMART_INDIVIDUAL",
  "SMART_COMBINED",
  "LEGACY_INDIVIDUAL",
  "LEGACY_COMBINED",
];

function generateBatchNumber(businessDateKey: string): string {
  const rand = crypto.randomUUID().slice(0, 6).toUpperCase();
  return `SB-${businessDateKey.replaceAll("-", "")}-${rand}`;
}

function bucketKey(category: OrderCategory, isCombined: boolean): ReportTemplateKey {
  return `${category}_${isCombined ? "COMBINED" : "INDIVIDUAL"}` as ReportTemplateKey;
}

/**
 * Splits eligible orders into the 4 real report buckets (spec: Smart vs
 * Legacy × Combined vs Individual — see CLAUDE.md). Always returns all 4
 * keys, even when a category/grouping has zero orders that day — an empty
 * (headers-only) report is still generated for it, per explicit user
 * instruction ("deben de ser siempre 4 reportes"), rather than silently
 * omitting a bucket just because nothing landed in it today. Orders with no
 * category predate the SMART/LEGACY tagging added at import time and can't
 * be placed in any bucket, so they're excluded here and reported back to
 * the caller rather than guessed at.
 */
function buildShippingBuckets(orders: (Order & { category: OrderCategory })[]): Map<ReportTemplateKey, { category: OrderCategory; orders: Order[] }> {
  const buckets = new Map<ReportTemplateKey, { category: OrderCategory; orders: Order[] }>();
  for (const category of CATEGORIES) {
    buckets.set(bucketKey(category, false), { category, orders: [] });
    buckets.set(bucketKey(category, true), { category, orders: [] });

    const categoryOrders = orders.filter((o) => o.category === category);
    for (const grouped of groupOrdersForShipping(categoryOrders)) {
      const key = bucketKey(category, grouped.isCombined);
      buckets.get(key)!.orders.push(grouped.order);
    }
  }
  return buckets;
}

// Shared by POST "/" and GET "/preview" so the two can never disagree about
// which orders are actually eligible to ship right now — the exact
// "duplicated query logic drifts apart" bug class this project has hit
// more than once before (see the EasyPost auto-link candidate-query
// history in CLAUDE.md). Pure mechanical extraction of what POST "/" has
// always computed inline; no behavior change.
async function fetchBatchEligibleOrders(db: Kysely<Database>) {
  // eligible_ship_at <= now, not just order_status = READY_TO_SHIP — for
  // an OPERATIONAL order the two should already agree (the midnight
  // release Cron only flips status once eligible_ship_at has actually
  // passed), but a HISTORICAL_BACKFILL order's status came verbatim from
  // the old spreadsheet's own "Awaiting Shipment" label, with no
  // guarantee its eligible_ship_at (also taken verbatim from that file)
  // is actually due yet. Real production bug found 2026-08-27: a batch
  // swept in 347 READY_TO_SHIP orders whose real Expected Ship Dates
  // ranged from 3 days to 3 weeks in the *future* — trusting order_status
  // alone would have handed staff a report telling them to ship orders
  // before their legitimate hold/expected date. This is the same
  // "ground truth over stale bookkeeping" principle already applied
  // elsewhere (EasyPost auto-link overriding ON_HOLD when a real label
  // exists), just in the opposite direction: don't let a stale status
  // override a real future date.
  const eligibilityCutoff = new Date().toISOString();
  const allEligibleOrders = await db
    .selectFrom("orders")
    .selectAll()
    .where("order_status", "=", "READY_TO_SHIP")
    .where("active_shipping_batch_id", "is", null)
    .where("deleted_at", "is", null)
    .where("eligible_ship_at", "<=", eligibilityCutoff)
    .orderBy("state")
    .orderBy("shipping_recipient_name")
    .execute();

  return {
    eligibleOrders: allEligibleOrders.filter((o): o is Order & { category: OrderCategory } => o.category !== null),
    uncategorized: allEligibleOrders.filter((o) => o.category === null),
  };
}

// Read-only preview of exactly what "Generate & download reports" would
// currently produce — same eligibility query and the same buildShippingBuckets
// grouping real generation uses, so a staff member can review who's about to
// ship and deselect anyone who shouldn't go out today (see the "Preview &
// approve orders" feature). Registered before GET "/:batchId" so a literal
// "preview" path segment can never be swallowed by the dynamic route,
// matching this project's own stated convention elsewhere (e.g. Deleted
// Orders' GET "/deleted").
shippingBatchesRoutes.get("/preview", async (c) => {
  const db = getDb(c.env.DB);
  const { eligibleOrders, uncategorized } = await fetchBatchEligibleOrders(db);
  const buckets = buildShippingBuckets(eligibleOrders);

  const bucketByOrderId = new Map<string, ReportTemplateKey>();
  for (const [key, bucket] of buckets) {
    for (const o of bucket.orders) bucketByOrderId.set(o.id, key);
  }

  return c.json({
    orders: eligibleOrders.map((o) => ({
      orderId: o.id,
      contractNumber: o.contract_number,
      shipToName: shipToName(o),
      state: o.state,
      category: o.category,
      reportBucket: bucketByOrderId.get(o.id)!,
      saleDate: o.sale_date,
      eligibleShipAt: o.eligible_ship_at,
    })),
    skippedUncategorizedCount: uncategorized.length,
  });
});

/**
 * The 4 report files for orders **actually marked shipped today** (a
 * shipment row whose `label_created_at` is on or after Central midnight
 * today) — the same SMART/LEGACY × COMBINED/INDIVIDUAL bulk-upload format
 * as a real batch, but a pure read: nothing is reserved, no order status
 * changes, no `shipping_batches`/`report_files`/R2 rows are written, and
 * the workbook is generated fresh on every request.
 *
 * This is what the Shipments Dashboard's "Generate & download reports"
 * button now downloads when there are no unbatched READY_TO_SHIP orders to
 * batch (the common case — staff ship almost everything via bulk "mark as
 * shipped", which never touches the batch pipeline). Before this, that
 * button re-served the most recent old `shipping_batches` row, whose report
 * XLSX objects were orphaned in a previous R2 bucket (the 2026-09-01
 * bucket switch during the R2 outage) and 404'd — every download showed
 * "Failed - No file" — and pointed at a weeks-old business date rather than
 * today's real shipments.
 */
async function fetchTodaysShippedBuckets(db: Kysely<Database>) {
  const businessDate = currentCentralDateKey();
  const sinceIso = zonedMidnightToUtc(businessDate, CENTRAL_TZ).toISOString();

  const rows = await db
    .selectFrom("shipments")
    .innerJoin("orders", "orders.id", "shipments.order_id")
    .selectAll("orders")
    .where("shipments.label_created_at", ">=", sinceIso)
    .where("shipments.normalized_status", "!=", "RETURN_TO_SENDER")
    .where("orders.deleted_at", "is", null)
    .orderBy("orders.state")
    .orderBy("orders.shipping_recipient_name")
    .execute();

  const categorized = rows.filter((o): o is Order & { category: OrderCategory } => o.category !== null);

  // A staff-set `combined_override` (the manual "Add Order" page's
  // Combined/Individual correction — worker/routes/orders.ts) wins outright,
  // same precedence buildShippedPayload's own Shipped-tab column already
  // gives it, bypassing the address/last-name prediction entirely. Needed
  // 2026-09-11: a handful of real family pairs share neither a matching nor
  // a hyphen-related surname (e.g. "Cecile A Perkins" / "Mark D Aparisio"),
  // so no name heuristic can ever infer they're combined — only a real
  // person confirming it can, and combined_override is how that's recorded.
  const overridden = categorized.filter((o) => o.combined_override !== null);
  const natural = categorized.filter((o) => o.combined_override === null);

  const buckets = buildShippingBuckets(natural);
  for (const o of overridden) {
    buckets.get(bucketKey(o.category, o.combined_override === "COMBINED"))!.orders.push(o);
  }

  return {
    businessDate,
    // Same bucketing (and same groupOrdersForShipping Combined/Individual
    // rule) a real batch uses — so these 4 files match what the batch
    // pipeline would have produced for the same set.
    buckets,
    skippedUncategorizedCount: rows.length - categorized.length,
    totalOrders: categorized.length,
  };
}

// Manifest for the button: which of the 4 files exist and how many rows
// each carries, plus today's business date for the filenames.
shippingBatchesRoutes.get("/todays-report", async (c) => {
  const db = getDb(c.env.DB);
  const { businessDate, buckets, totalOrders, skippedUncategorizedCount } = await fetchTodaysShippedBuckets(db);
  return c.json({
    businessDate,
    totalOrders,
    skippedUncategorizedCount,
    files: ALL_TEMPLATE_KEYS.map((key) => ({ templateKey: key, rowCount: buckets.get(key)?.orders.length ?? 0 })),
  });
});

/**
 * Real Report History persistence for today's on-demand report, called once
 * by the frontend right before it downloads the 4 files. Added 2026-09-15
 * — this whole `/todays-report*` path was originally a pure read (see
 * fetchTodaysShippedBuckets's own doc comment above), which meant Report
 * History silently stopped reflecting real day-to-day downloads the moment
 * this became the button's common path (production sits at ~0
 * READY_TO_SHIP most days, so the *other*, real reservation-based batch
 * endpoint almost never fires anymore).
 *
 * One `shipping_batches` row per business_date for this on-demand path
 * (`source: 'TODAYS_SHIPPED'`, migration 0019) — re-generating the same
 * day's report later just replaces that one row's 4 `report_files` (fresh
 * R2 objects, updated checksums/row counts), rather than piling up a new
 * Report History entry on every click. Deliberately never touches
 * `orders`/`shipping_batch_orders` at all — these orders are already
 * shipped; there's nothing to reserve, and setting
 * `active_shipping_batch_id` on them would risk permanently blocking a
 * later real batch if one of them ever got un-shipped and re-shipped
 * (`fetchBatchEligibleOrders` requires that column to be null).
 */
shippingBatchesRoutes.post("/todays-report/persist", async (c) => {
  const db = getDb(c.env.DB);
  const user = c.get("user");
  const correlationId = c.get("correlationId");
  const { businessDate, buckets, totalOrders } = await fetchTodaysShippedBuckets(db);

  const generated: Array<{ templateKey: ReportTemplateKey; buffer: ArrayBuffer; checksum: string; storageKey: string; rowCount: number }> = [];
  for (const key of ALL_TEMPLATE_KEYS) {
    const bucket = buckets.get(key)!;
    const productLines = await getProductLinesForCategory(db, bucket.category);
    const buffer = buildBulkShippingWorkbookBuffer(bucket.orders, businessDate, bucket.category, key, productLines);
    const checksum = await sha256Hex(buffer);
    generated.push({ templateKey: key, buffer, checksum, storageKey: "", rowCount: bucket.orders.length });
  }

  const existingBatch = await db
    .selectFrom("shipping_batches")
    .selectAll()
    .where("source", "=", "TODAYS_SHIPPED")
    .where("business_date", "=", businessDate)
    .where("voided_at", "is", null)
    .executeTakeFirst();

  const nowIso = new Date().toISOString();
  const batchId = existingBatch?.id ?? crypto.randomUUID();

  const existingReports = existingBatch
    ? await db.selectFrom("report_files").selectAll().where("shipping_batch_id", "=", batchId).execute()
    : [];
  const existingReportByKey = new Map(existingReports.map((r) => [r.template_key as ReportTemplateKey, r]));

  for (const g of generated) {
    const existingReport = existingReportByKey.get(g.templateKey);
    g.storageKey = existingReport?.storage_location ?? buildStorageKey("shipping-batches", batchId, `${g.templateKey}.xls`);
    await uploadFile(c.env.FILES, g.storageKey, g.buffer, XLS_CONTENT_TYPE);
  }

  if (existingBatch) {
    const updateStatements = [
      db
        .updateTable("shipping_batches")
        .set({ order_count: totalOrders, generated_at: nowIso, generated_by: user.id })
        .where("id", "=", batchId)
        .compile(),
      ...generated.map((g) =>
        db
          .updateTable("report_files")
          .set({ checksum: g.checksum, row_count: g.rowCount, format: "XLS", generated_at: nowIso, generated_by: user.id })
          .where("shipping_batch_id", "=", batchId)
          .where("template_key", "=", g.templateKey)
          .compile(),
      ),
    ];
    await runAtomicBatch(c.env.DB, updateStatements);
  } else {
    const batchNumber = generateBatchNumber(businessDate);
    const insertStatements = [
      db
        .insertInto("shipping_batches")
        .values({
          id: batchId,
          batch_number: batchNumber,
          business_date: businessDate,
          status: "COMPLETE",
          generated_by: user.id,
          generated_at: nowIso,
          report_version: 1,
          order_count: totalOrders,
          idempotency_key: null,
          source: "TODAYS_SHIPPED",
        })
        .compile(),
      ...generated.map((g) =>
        db
          .insertInto("report_files")
          .values({
            id: crypto.randomUUID(),
            shipping_batch_id: batchId,
            template_key: g.templateKey,
            format: "XLS",
            storage_location: g.storageKey,
            checksum: g.checksum,
            row_count: g.rowCount,
            generated_by: user.id,
          })
          .compile(),
      ),
    ];
    await runAtomicBatch(c.env.DB, insertStatements);
  }

  await recordAudit(db, {
    userId: user.id,
    action: existingBatch ? "TODAYS_REPORT_REGENERATED" : "TODAYS_REPORT_GENERATED",
    entityType: "SHIPPING_BATCH",
    entityId: batchId,
    newValues: { businessDate, orderCount: totalOrders },
    // 2026-09-22: was recording no reason at all — matches the
    // hardcoded-descriptive-reason convention already used elsewhere
    // (e.g. ORDER_CREATED_MANUALLY) instead of leaving this blank.
    reason: existingBatch
      ? `Regenerated the ${businessDate} shipping reports via the Shipments page's "Generate & download reports" button.`
      : `Generated the ${businessDate} shipping reports via the Shipments page's "Generate & download reports" button.`,
    correlationId,
  });

  return c.json({ batchId, businessDate, totalOrders });
});

// One freshly-generated .xls for `templateKey`, streamed straight back —
// no R2, no DB writes here (the frontend calls POST .../persist once,
// separately, right before these 4 downloads, so Report History still
// gets a real record — see that endpoint's own doc comment). A category/
// grouping with zero orders today still downloads (headers only), matching
// the "always 4 reports" rule.
shippingBatchesRoutes.get("/todays-report/:templateKey", async (c) => {
  const templateKey = c.req.param("templateKey") as ReportTemplateKey;
  if (!ALL_TEMPLATE_KEYS.includes(templateKey)) {
    return c.json({ error: "INVALID_INPUT", message: "Unknown report template." }, 400);
  }

  const db = getDb(c.env.DB);
  const { businessDate, buckets } = await fetchTodaysShippedBuckets(db);
  const bucket = buckets.get(templateKey)!;
  const productLines = await getProductLinesForCategory(db, bucket.category);
  const buffer = buildBulkShippingWorkbookBuffer(bucket.orders, businessDate, bucket.category, templateKey, productLines);

  return new Response(buffer, {
    headers: {
      "Content-Type": XLS_CONTENT_TYPE,
      "Content-Disposition": `attachment; filename="${templateKey}_${businessDate}.xls"`,
    },
  });
});

shippingBatchesRoutes.post("/", async (c) => {
  const db = getDb(c.env.DB);
  const user = c.get("user");
  const correlationId = c.get("correlationId");
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const idempotencyKey = typeof body.idempotency_key === "string" && body.idempotency_key ? body.idempotency_key : null;

  if (idempotencyKey) {
    const existing = await db
      .selectFrom("shipping_batches")
      .selectAll()
      .where("idempotency_key", "=", idempotencyKey)
      .executeTakeFirst();
    if (existing) return c.json(existing);
  }

  // Optional allow-list from the preview-and-approve flow: the exact set of
  // order ids a staff member reviewed and checked. Deliberately an
  // allow-list, not an exclude-list — see shippingBatchSelection.ts's own
  // doc comment for why an order that became eligible *after* the preview
  // loaded must never be swept in just because it wasn't excluded.
  // Array.isArray (not truthiness) so `approved_order_ids: []` — "I
  // approved nothing" — is correctly distinguished from the field being
  // omitted entirely ("legacy call, behave exactly as before").
  const rawApprovedIds = body.approved_order_ids;
  let approvedOrderIds: Set<string> | null = null;
  if (rawApprovedIds !== undefined) {
    if (!Array.isArray(rawApprovedIds) || !rawApprovedIds.every((id) => typeof id === "string")) {
      return c.json({ error: "INVALID_INPUT", message: "approved_order_ids must be an array of order id strings." }, 400);
    }
    approvedOrderIds = new Set(rawApprovedIds);
  }

  const { eligibleOrders: allTrulyEligible, uncategorized } = await fetchBatchEligibleOrders(db);
  const { finalOrders: eligibleOrders, skippedNoLongerEligibleCount } = applyApprovedOrderSelection(allTrulyEligible, approvedOrderIds);

  if (eligibleOrders.length === 0) {
    if (approvedOrderIds) {
      // A user-driven selection producing zero must never silently fall
      // back to re-serving an old report — that fallback below exists for
      // "nothing was ever eligible," not "the user approved nothing" (or
      // "everything they approved raced out of eligibility"). Silently
      // handing back yesterday's report here would ignore their choice.
      return c.json(
        {
          error: "NO_ORDERS_APPROVED",
          message:
            approvedOrderIds.size === 0
              ? "No orders were approved, so nothing was generated."
              : "None of the approved orders are still eligible — they may have been included in another batch, put back on hold, or removed since you opened the preview. Please try again.",
        },
        422,
      );
    }

    if (uncategorized.length > 0) {
      // A real, actionable problem (orders exist but can't be placed in
      // any bucket) — worth surfacing as an error rather than silently
      // reusing an old report, since staff need to go fix the category.
      return c.json(
        {
          error: "NO_ELIGIBLE_ORDERS",
          message: `There are no categorized READY_TO_SHIP orders right now (${uncategorized.length} order(s) are missing a Smart/Legacy category and were skipped).`,
        },
        422,
      );
    }

    // Nothing new to batch — per explicit user instruction, clicking
    // "Generate & download reports" should still produce a downloadable
    // file every time, not a bare error. Re-serve the most recent
    // non-voided batch's already-generated reports instead: no new
    // `shipping_batches` row is created (so Report History doesn't get a
    // duplicate/empty entry), and the response carries `reused: true` so
    // the frontend can show an honest "this isn't new" notice instead of
    // implying a fresh report was just generated.
    const lastBatch = await db
      .selectFrom("shipping_batches")
      .selectAll()
      .where("voided_at", "is", null)
      .orderBy("generated_at", "desc")
      .executeTakeFirst();

    if (!lastBatch) {
      return c.json(
        {
          error: "NO_ELIGIBLE_ORDERS",
          message: "There are no unbatched READY_TO_SHIP orders right now, and no previous report exists to re-download.",
        },
        422,
      );
    }

    return c.json({
      ...lastBatch,
      reused: true,
      reusedMessage: "This report was generated previously — it doesn't include new orders.",
    });
  }

  const businessDate = currentCentralDateKey();
  const batchId = crypto.randomUUID();
  const batchNumber = generateBatchNumber(businessDate);
  const nowIso = new Date().toISOString();

  const buckets = buildShippingBuckets(eligibleOrders);

  // Generate + store all non-empty reports BEFORE touching any order/batch
  // state (spec §16.4): if any report fails, nothing about the orders or the
  // batch changes — no partially-batched, ambiguous state.
  const reportFileRows: Array<{
    id: string;
    template_key: ReportTemplateKey;
    format: "XLS";
    storage_location: string;
    checksum: string;
    row_count: number;
  }> = [];

  try {
    for (const [key, bucket] of buckets) {
      const productLines = await getProductLinesForCategory(db, bucket.category);
      const buffer = buildBulkShippingWorkbookBuffer(bucket.orders, businessDate, bucket.category, key, productLines);
      const checksum = await sha256Hex(buffer);
      const storageKey = buildStorageKey("shipping-batches", batchId, `${key}.xls`);
      await uploadFile(c.env.FILES, storageKey, buffer, XLS_CONTENT_TYPE);
      reportFileRows.push({
        id: crypto.randomUUID(),
        template_key: key,
        format: "XLS",
        storage_location: storageKey,
        checksum,
        row_count: bucket.orders.length,
      });
    }
  } catch (err) {
    await recordAudit(db, {
      userId: user.id,
      action: "SHIPPING_BATCH_GENERATION_FAILED",
      entityType: "SHIPPING_BATCH",
      entityId: batchId,
      reason: err instanceof Error ? err.message : String(err),
      correlationId,
    });
    return c.json(
      { error: "REPORT_GENERATION_FAILED", message: "Could not generate all required reports. No orders were batched." },
      500,
    );
  }

  const batchInsert = db
    .insertInto("shipping_batches")
    .values({
      id: batchId,
      batch_number: batchNumber,
      business_date: businessDate,
      status: "COMPLETE",
      generated_by: user.id,
      generated_at: nowIso,
      report_version: 1,
      order_count: eligibleOrders.length,
      idempotency_key: idempotencyKey,
    })
    .compile();

  const orderLinkInserts = eligibleOrders.map((o) =>
    db
      .insertInto("shipping_batch_orders")
      .values({ shipping_batch_id: batchId, order_id: o.id })
      .compile(),
  );

  const reportFileInserts = reportFileRows.map((r) =>
    db
      .insertInto("report_files")
      .values({ ...r, shipping_batch_id: batchId, generated_by: user.id })
      .compile(),
  );

  const orderUpdates = eligibleOrders.map((o) =>
    db
      .updateTable("orders")
      .set({ order_status: "BATCHED", active_shipping_batch_id: batchId, updated_at: nowIso })
      .where("id", "=", o.id)
      .where("active_shipping_batch_id", "is", null) // guard against a concurrent double-batch race
      .compile(),
  );

  try {
    await runAtomicBatch(c.env.DB, [batchInsert, ...orderLinkInserts, ...reportFileInserts, ...orderUpdates]);
  } catch (err) {
    // Atomic batch failed -> nothing in it committed, including the batch
    // row itself. Record a fresh FAILED row as its own standalone insert.
    await db
      .insertInto("shipping_batches")
      .values({
        id: batchId,
        batch_number: batchNumber,
        business_date: businessDate,
        status: "FAILED",
        generated_by: user.id,
        generated_at: nowIso,
        report_version: 1,
        order_count: 0,
        idempotency_key: idempotencyKey,
      })
      .execute()
      .catch(() => {});

    await recordAudit(db, {
      userId: user.id,
      action: "SHIPPING_BATCH_COMMIT_FAILED",
      entityType: "SHIPPING_BATCH",
      entityId: batchId,
      reason: err instanceof Error ? err.message : String(err),
      correlationId,
    });

    return c.json(
      { error: "BATCH_COMMIT_FAILED", message: "Could not commit the batch. No orders were changed. Please retry." },
      500,
    );
  }

  await recordAudit(db, {
    userId: user.id,
    action: "SHIPPING_BATCH_GENERATED",
    entityType: "SHIPPING_BATCH",
    entityId: batchId,
    newValues: {
      batchNumber,
      orderCount: eligibleOrders.length,
      businessDate,
      buckets: Object.fromEntries([...buckets].map(([key, b]) => [key, b.orders.length])),
      skippedUncategorizedCount: uncategorized.length,
      // Only present when this generation went through the preview-and-approve
      // flow — records which of the truly-eligible orders at generation time
      // were NOT included (either deliberately deselected, or raced out of
      // eligibility between the preview loading and this request landing;
      // the two aren't distinguishable server-side, and that's fine — the id
      // list itself is the useful audit fact, mirroring the existing
      // uncategorized-id-list precedent right below).
      ...(approvedOrderIds
        ? {
            approvedSelection: true,
            skippedNoLongerEligibleCount,
            notIncludedOrderIds: allTrulyEligible.filter((o) => !approvedOrderIds!.has(o.id)).map((o) => o.id),
          }
        : {}),
    },
    correlationId,
  });

  if (uncategorized.length > 0) {
    await recordAudit(db, {
      userId: user.id,
      action: "SHIPPING_BATCH_ORDERS_SKIPPED_UNCATEGORIZED",
      entityType: "SHIPPING_BATCH",
      entityId: batchId,
      reason: "Orders predate SMART/LEGACY categorization and were left in the ship queue.",
      newValues: { orderIds: uncategorized.map((o) => o.id) },
      correlationId,
    });
  }

  const created = await db.selectFrom("shipping_batches").selectAll().where("id", "=", batchId).executeTakeFirstOrThrow();
  return c.json(
    {
      ...created,
      skippedUncategorizedCount: uncategorized.length,
      ...(approvedOrderIds ? { skippedNoLongerEligibleCount } : {}),
    },
    201,
  );
});

// Report History's list. Optional `from` / `to` ("YYYY-MM-DD", inclusive) filter on the
// batch's business date IN SQL, before the limit — so a date range can reach batches
// older than the newest ones. The cap was 50 (about two months of daily batches);
// the page now shows the first 10 and expands to the whole list, so it is 500.
const BATCH_LIST_LIMIT = 500;
const BATCH_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

shippingBatchesRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  const { from, to } = c.req.query();
  let query = db.selectFrom("shipping_batches").selectAll();
  if (from && BATCH_DATE_RE.test(from)) query = query.where("business_date", ">=", from);
  if (to && BATCH_DATE_RE.test(to)) query = query.where("business_date", "<=", to);
  const batches = await query.orderBy("generated_at", "desc").limit(BATCH_LIST_LIMIT).execute();
  return c.json(batches);
});

shippingBatchesRoutes.get("/:batchId", async (c) => {
  const db = getDb(c.env.DB);
  const batchId = c.req.param("batchId");
  if (!batchId) return c.json({ error: "INVALID_INPUT" }, 400);

  const batch = await db.selectFrom("shipping_batches").selectAll().where("id", "=", batchId).executeTakeFirst();
  if (!batch) return c.json({ error: "NOT_FOUND" }, 404);

  const reports = await db.selectFrom("report_files").selectAll().where("shipping_batch_id", "=", batchId).execute();
  return c.json({ ...batch, reports });
});

// 2026-09-23: reintroduced (removed on 2026-08-24 per explicit request, in
// favor of individual downloads only) — not to replace individual
// downloads, but *alongside* them, specifically for the "download all"
// convenience click. Multiple auto-triggered `<a download>` clicks from one
// button click hit Chrome's real "automatic multiple downloads" block —
// confirmed live in the Browser pane (server correctly served all 4 files,
// the browser only let the first one through) — and no client-side trick
// can reliably bypass that; only a single download (this ZIP) or a
// separate real click per file (the individual buttons, unchanged) can.
// Works for both a real reserved batch and a persisted TODAYS_SHIPPED one,
// since both have real report_files rows backed by real R2 objects by the
// time this is ever called.
shippingBatchesRoutes.get("/:batchId/reports/download-all", async (c) => {
  const db = getDb(c.env.DB);
  const batchId = c.req.param("batchId");
  if (!batchId) return c.json({ error: "INVALID_INPUT" }, 400);

  const batch = await db.selectFrom("shipping_batches").selectAll().where("id", "=", batchId).executeTakeFirst();
  if (!batch) return c.json({ error: "NOT_FOUND" }, 404);

  const reports = await db.selectFrom("report_files").selectAll().where("shipping_batch_id", "=", batchId).execute();
  if (reports.length === 0) return c.json({ error: "NO_REPORTS" }, 404);

  const entries: Record<string, Uint8Array> = {};
  for (const report of reports) {
    const object = await downloadFile(c.env.FILES, report.storage_location);
    if (!object) return c.json({ error: "FILE_MISSING", message: `Missing report file: ${report.template_key}` }, 404);
    const isLegacyXlsx = report.format === "XLSX";
    const bytes = new Uint8Array(await object.arrayBuffer());
    entries[`${report.template_key}.${isLegacyXlsx ? "xlsx" : "xls"}`] = bytes;
  }

  // level: 0 — the XLSX/XLS contents are already compressed internally, so
  // re-compressing here just spends CPU for no size benefit (same reasoning
  // already used the one other time this app zipped report files).
  const zipped = zipSync(entries, { level: 0 });
  return new Response(zipped, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${batch.batch_number}.zip"`,
    },
  });
});

shippingBatchesRoutes.get("/:batchId/reports/:reportFileId/download", async (c) => {
  const db = getDb(c.env.DB);
  const reportFileId = c.req.param("reportFileId");
  if (!reportFileId) return c.json({ error: "INVALID_INPUT" }, 400);

  const report = await db.selectFrom("report_files").selectAll().where("id", "=", reportFileId).executeTakeFirst();
  if (!report) return c.json({ error: "NOT_FOUND" }, 404);

  const object = await downloadFile(c.env.FILES, report.storage_location);
  if (!object) return c.json({ error: "FILE_MISSING" }, 404);

  // format-aware: a report generated before 2026-09-15 is a real .xlsx
  // object in R2 (the format switch didn't rewrite history) — only a row
  // whose own `format` says "XLS" was actually written as BIFF8.
  const isLegacyXlsx = report.format === "XLSX";
  return new Response(object.body, {
    headers: {
      "Content-Type": isLegacyXlsx
        ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : XLS_CONTENT_TYPE,
      "Content-Disposition": `attachment; filename="${report.template_key}.${isLegacyXlsx ? "xlsx" : "xls"}"`,
    },
  });
});


shippingBatchesRoutes.post("/:batchId/void", requireRole("ADMIN"), async (c) => {
  const db = getDb(c.env.DB);
  const batchId = c.req.param("batchId");
  if (!batchId) return c.json({ error: "INVALID_INPUT" }, 400);

  const batch = await db.selectFrom("shipping_batches").selectAll().where("id", "=", batchId).executeTakeFirst();
  if (!batch) return c.json({ error: "NOT_FOUND" }, 404);
  if (batch.status === "VOIDED") return c.json({ error: "ALREADY_VOIDED" }, 409);

  const body = await c.req.json().catch(() => null);
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (!reason) return c.json({ error: "INVALID_INPUT", message: "A void reason is required." }, 400);

  const user = c.get("user");
  const nowIso = new Date().toISOString();

  await db
    .updateTable("shipping_batches")
    .set({ status: "VOIDED", voided_at: nowIso, voided_by: user.id, void_reason: reason })
    .where("id", "=", batchId)
    .execute();

  // Voiding a batch releases its orders back to the ship queue — it does
  // not resurrect ON_HOLD or change hold calculations, just un-claims them.
  const batchOrders = await db
    .selectFrom("shipping_batch_orders")
    .select("order_id")
    .where("shipping_batch_id", "=", batchId)
    .execute();

  for (const { order_id } of batchOrders) {
    await db
      .updateTable("orders")
      .set({ order_status: "READY_TO_SHIP", active_shipping_batch_id: null, updated_at: nowIso })
      .where("id", "=", order_id)
      .where("order_status", "=", "BATCHED")
      .execute();
  }

  await recordAudit(db, {
    userId: user.id,
    action: "SHIPPING_BATCH_VOIDED",
    entityType: "SHIPPING_BATCH",
    entityId: batchId,
    reason,
    correlationId: c.get("correlationId"),
  });

  const updated = await db.selectFrom("shipping_batches").selectAll().where("id", "=", batchId).executeTakeFirstOrThrow();
  return c.json(updated);
});
