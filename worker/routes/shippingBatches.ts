import { Hono } from "hono";
import { getDb } from "../db/client";
import { runAtomicBatch } from "../db/batch";
import { uploadFile, downloadFile, sha256Hex, buildStorageKey } from "../lib/storage";
import { recordAudit } from "../lib/audit";
import { currentCentralDateKey } from "../lib/centralTime";
import { buildWorkbookBuffer } from "../lib/reportEngine";
import { REPORT_TEMPLATES } from "../lib/reportTemplates";
import { requireAuth, requireRole, type AppEnv } from "../middleware/auth";

export const shippingBatchesRoutes = new Hono<AppEnv>();
shippingBatchesRoutes.use("*", requireAuth);

const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function generateBatchNumber(businessDateKey: string): string {
  const rand = crypto.randomUUID().slice(0, 6).toUpperCase();
  return `SB-${businessDateKey.replaceAll("-", "")}-${rand}`;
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

  const eligibleOrders = await db
    .selectFrom("orders")
    .selectAll()
    .where("order_status", "=", "READY_TO_SHIP")
    .where("active_shipping_batch_id", "is", null)
    .orderBy("state")
    .orderBy("shipping_recipient_name")
    .execute();

  if (eligibleOrders.length === 0) {
    return c.json({ error: "NO_ELIGIBLE_ORDERS", message: "There are no unbatched READY_TO_SHIP orders right now." }, 422);
  }

  const businessDate = currentCentralDateKey();
  const batchId = crypto.randomUUID();
  const batchNumber = generateBatchNumber(businessDate);
  const nowIso = new Date().toISOString();

  // Generate + store all 4 reports BEFORE touching any order/batch state
  // (spec §16.4): if any report fails, nothing about the orders or the
  // batch changes — no partially-batched, ambiguous state.
  const reportFileRows: Array<{
    id: string;
    template_key: (typeof REPORT_TEMPLATES)[number]["key"];
    format: "XLSX";
    storage_location: string;
    checksum: string;
    row_count: number;
  }> = [];

  try {
    for (const template of REPORT_TEMPLATES) {
      const buffer = buildWorkbookBuffer(template.columns, eligibleOrders, template.title);
      const checksum = await sha256Hex(buffer);
      const storageKey = buildStorageKey("shipping-batches", batchId, `${template.key}.xlsx`);
      await uploadFile(c.env.FILES, storageKey, buffer, XLSX_CONTENT_TYPE);
      reportFileRows.push({
        id: crypto.randomUUID(),
        template_key: template.key,
        format: "XLSX",
        storage_location: storageKey,
        checksum,
        row_count: eligibleOrders.length,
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
    newValues: { batchNumber, orderCount: eligibleOrders.length, businessDate },
    correlationId,
  });

  const created = await db.selectFrom("shipping_batches").selectAll().where("id", "=", batchId).executeTakeFirstOrThrow();
  return c.json(created, 201);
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
