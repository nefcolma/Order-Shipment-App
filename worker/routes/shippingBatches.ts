import { Hono } from "hono";
import { zipSync } from "fflate";
import { getDb } from "../db/client";
import { runAtomicBatch } from "../db/batch";
import { uploadFile, downloadFile, sha256Hex, buildStorageKey } from "../lib/storage";
import { recordAudit } from "../lib/audit";
import { currentCentralDateKey } from "../lib/centralTime";
import { buildBulkShippingWorkbookBuffer, getProductLinesForCategory } from "../lib/bulkShippingReport";
import { groupOrdersForShipping } from "../lib/shipmentGrouping";
import type { Order, OrderCategory, ReportTemplateKey } from "../db/types";
import { requireAuth, requireRole, type AppEnv } from "../middleware/auth";

export const shippingBatchesRoutes = new Hono<AppEnv>();
shippingBatchesRoutes.use("*", requireAuth);

const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const CATEGORIES: OrderCategory[] = ["SMART", "LEGACY"];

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

  const allEligibleOrders = await db
    .selectFrom("orders")
    .selectAll()
    .where("order_status", "=", "READY_TO_SHIP")
    .where("active_shipping_batch_id", "is", null)
    .orderBy("state")
    .orderBy("shipping_recipient_name")
    .execute();

  const uncategorized = allEligibleOrders.filter((o) => o.category === null);
  const eligibleOrders = allEligibleOrders.filter((o): o is Order & { category: OrderCategory } => o.category !== null);

  if (eligibleOrders.length === 0) {
    return c.json(
      {
        error: "NO_ELIGIBLE_ORDERS",
        message:
          uncategorized.length > 0
            ? `There are no categorized READY_TO_SHIP orders right now (${uncategorized.length} order(s) are missing a Smart/Legacy category and were skipped).`
            : "There are no unbatched READY_TO_SHIP orders right now.",
      },
      422,
    );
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
    format: "XLSX";
    storage_location: string;
    checksum: string;
    row_count: number;
  }> = [];

  try {
    for (const [key, bucket] of buckets) {
      const productLines = await getProductLinesForCategory(db, bucket.category);
      const buffer = buildBulkShippingWorkbookBuffer(bucket.orders, businessDate, bucket.category, key, productLines);
      const checksum = await sha256Hex(buffer);
      const storageKey = buildStorageKey("shipping-batches", batchId, `${key}.xlsx`);
      await uploadFile(c.env.FILES, storageKey, buffer, XLSX_CONTENT_TYPE);
      reportFileRows.push({
        id: crypto.randomUUID(),
        template_key: key,
        format: "XLSX",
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
  return c.json({ ...created, skippedUncategorizedCount: uncategorized.length }, 201);
});

shippingBatchesRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  const batches = await db.selectFrom("shipping_batches").selectAll().orderBy("generated_at", "desc").limit(50).execute();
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

shippingBatchesRoutes.get("/:batchId/reports/:reportFileId/download", async (c) => {
  const db = getDb(c.env.DB);
  const reportFileId = c.req.param("reportFileId");
  if (!reportFileId) return c.json({ error: "INVALID_INPUT" }, 400);

  const report = await db.selectFrom("report_files").selectAll().where("id", "=", reportFileId).executeTakeFirst();
  if (!report) return c.json({ error: "NOT_FOUND" }, 404);

  const object = await downloadFile(c.env.FILES, report.storage_location);
  if (!object) return c.json({ error: "FILE_MISSING" }, 404);

  return new Response(object.body, {
    headers: {
      "Content-Type": XLSX_CONTENT_TYPE,
      "Content-Disposition": `attachment; filename="${report.template_key}.xlsx"`,
    },
  });
});

/**
 * A single ZIP containing every report file for the batch. "Generate &
 * download reports" and "Download all reports" used to loop over each
 * report and trigger a separate <a download> click per file — real bug,
 * confirmed via network-request inspection that the browser (Chrome's
 * "this site wants to download multiple files" protection) was silently
 * dropping every download after the first, with no error the frontend
 * could detect (a plain <a> click has no success/failure signal). One
 * ZIP sidesteps the browser's multi-download gate entirely — a single
 * click always downloads exactly one file, in every browser, with no
 * permission prompt.
 */
shippingBatchesRoutes.get("/:batchId/reports/download-all", async (c) => {
  const db = getDb(c.env.DB);
  const batchId = c.req.param("batchId");
  if (!batchId) return c.json({ error: "INVALID_INPUT" }, 400);

  const batch = await db.selectFrom("shipping_batches").selectAll().where("id", "=", batchId).executeTakeFirst();
  if (!batch) return c.json({ error: "NOT_FOUND" }, 404);

  const reports = await db.selectFrom("report_files").selectAll().where("shipping_batch_id", "=", batchId).execute();
  if (reports.length === 0) return c.json({ error: "NO_REPORTS" }, 404);

  const files: Record<string, Uint8Array> = {};
  for (const report of reports) {
    const object = await downloadFile(c.env.FILES, report.storage_location);
    if (!object) return c.json({ error: "FILE_MISSING", message: `Missing file for ${report.template_key}.` }, 404);
    files[`${report.template_key}.xlsx`] = new Uint8Array(await object.arrayBuffer());
  }

  const zipped = zipSync(files, { level: 0 }); // already-compressed XLSX contents — skip re-compressing them
  return new Response(zipped, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${batch.batch_number}_${batch.business_date}.zip"`,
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
