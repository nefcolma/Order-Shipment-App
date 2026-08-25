import { Hono, type Context } from "hono";
import { getDb } from "../db/client";
import { runAtomicBatch, chunk } from "../db/batch";
import { uploadFile, downloadFile, sha256Hex, buildStorageKey } from "../lib/storage";
import { recordAudit } from "../lib/audit";
import { parseMasterlistWorkbook, MasterlistFileError, type MappedRow } from "../lib/masterlistImport";
import { requireAuth, requireRole, type AppEnv } from "../middleware/auth";

/**
 * Backfill import for the user's real "Smart Shipment Masterlist.xlsx" —
 * a separate pipeline from the real-CET importer (worker/routes/imports.ts)
 * since the source shape and scale are both fundamentally different (see
 * worker/lib/masterlistImport.ts's own header comment, and CLAUDE.md's
 * "Investigated: importing the real Masterlist.xlsx" note). ADMIN-only,
 * matching the existing HISTORICAL_BACKFILL-mode restriction on the CET
 * importer — this always runs in that mode.
 *
 * At real-world scale (~66k rows) this can't be parsed/deduped/inserted in
 * one request without risking a Worker CPU-time timeout, so it's split:
 * POST /preview does the (potentially slow but I/O-bound, not CPU-bound)
 * parsing + dedup once and stores the prepared row list to R2; POST
 * /:batchId/commit-chunk inserts ~500 rows per call and is safe to call
 * repeatedly until it reports `done`, since the already-committed count is
 * derived from a live COUNT(*) against `orders` rather than kept in
 * memory — a dropped connection just means resuming from where it left
 * off, not restarting.
 */
export const masterlistImportRoutes = new Hono<AppEnv>();
masterlistImportRoutes.use("*", requireAuth, requireRole("ADMIN"));

const ALLOWED_EXTENSIONS = [".xlsx"];
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const COMMIT_CHUNK_SIZE = 500;

interface MappedRow extends MappedRow {}

function planStorageKey(batchId: string): string {
  return buildStorageKey("masterlist-uploads", batchId, "plan.json");
}

masterlistImportRoutes.post("/preview", async (c) => {
  const user = c.get("user");
  const db = getDb(c.env.DB);
  const correlationId = c.get("correlationId");

  const body = await c.req.parseBody().catch(() => null);
  const file = body?.["file"];
  if (!(file instanceof File)) {
    return c.json({ error: "INVALID_INPUT", message: "A file upload named 'file' is required." }, 400);
  }
  const filename = file.name || "upload.xlsx";
  const ext = filename.slice(filename.lastIndexOf(".")).toLowerCase();
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    return c.json({ error: "UNSAFE_FILE", message: 'Only .xlsx is supported for this import.' }, 400);
  }
  if (file.size > MAX_FILE_BYTES) {
    return c.json({ error: "FILE_TOO_LARGE", message: "File exceeds the maximum allowed size." }, 400);
  }

  const buffer = await file.arrayBuffer();
  const fileHash = await sha256Hex(buffer);
  const importBatchId = crypto.randomUUID();

  let parseResult;
  try {
    parseResult = parseMasterlistWorkbook(buffer);
  } catch (err) {
    const code = err instanceof MasterlistFileError ? err.code : "UNSAFE_FILE";
    const message = err instanceof Error ? err.message : "Failed to parse file.";
    return c.json({ error: code, message }, 400);
  }

  // Against-existing dedup, chunked the same way the CET importer does it.
  const existingContractNumbers = new Set<string>();
  for (const group of chunk(
    parseResult.rows.map((r) => r.contractNumber),
    200,
  )) {
    if (group.length === 0) continue;
    const existing = await db.selectFrom("orders").select("contract_number").where("contract_number", "in", group).execute();
    for (const e of existing) existingContractNumbers.add(e.contract_number);
  }

  const newRows: MappedRow[] = parseResult.rows.filter((r) => !existingContractNumbers.has(r.contractNumber));
  const existingDuplicateCount = parseResult.rows.length - newRows.length;

  const storageKey = buildStorageKey("masterlist-uploads", importBatchId, filename);
  await uploadFile(c.env.FILES, storageKey, buffer);
  await uploadFile(
    c.env.FILES,
    planStorageKey(importBatchId),
    new TextEncoder().encode(JSON.stringify(newRows)),
    "application/json",
  );

  await db
    .insertInto("import_batches")
    .values({
      id: importBatchId,
      import_mode: "HISTORICAL_BACKFILL",
      category: null,
      original_filename: filename,
      file_hash: fileHash,
      storage_location: storageKey,
      uploaded_by: user.id,
      status: "VALIDATING",
      total_rows: newRows.length,
      duplicate_rows: existingDuplicateCount + parseResult.droppedCrossSheetDuplicates,
    })
    .execute();

  await recordAudit(db, {
    userId: user.id,
    action: "MASTERLIST_IMPORT_PREVIEWED",
    entityType: "IMPORT_BATCH",
    entityId: importBatchId,
    newValues: {
      sheetCounts: parseResult.sheetCounts,
      droppedCrossSheetDuplicates: parseResult.droppedCrossSheetDuplicates,
      existingDuplicateCount,
      newRows: newRows.length,
    },
    correlationId,
  });

  return c.json({
    importBatchId,
    sheetCounts: parseResult.sheetCounts,
    droppedCrossSheetDuplicates: parseResult.droppedCrossSheetDuplicates,
    existingDuplicateCount,
    newRowCount: newRows.length,
    warnings: parseResult.warnings,
    sample: newRows.slice(0, 10).map((r) => ({
      sourceSheet: r.sourceSheet,
      contractNumber: r.contractNumber,
      billToName: r.order.purchaser_name,
      shipToName: r.order.shipping_recipient_name,
      category: r.order.category,
      orderStatus: r.order.order_status,
      hasTrackingNumber: Boolean(r.shipment),
    })),
  });
});

masterlistImportRoutes.post("/:batchId/commit-chunk", async (c) => {
  const db = getDb(c.env.DB);
  const batchId = c.req.param("batchId");
  if (!batchId) return c.json({ error: "INVALID_INPUT" }, 400);

  const batch = await db.selectFrom("import_batches").selectAll().where("id", "=", batchId).executeTakeFirst();
  if (!batch) return c.json({ error: "NOT_FOUND" }, 404);
  if (batch.import_mode !== "HISTORICAL_BACKFILL" || batch.status === "REJECTED" || batch.status === "FAILED") {
    return c.json({ error: "NOT_COMMITTABLE", message: `This batch is ${batch.status} and cannot be committed.` }, 409);
  }

  const planObj = await downloadFile(c.env.FILES, planStorageKey(batchId));
  if (!planObj) return c.json({ error: "PLAN_MISSING", message: "The prepared row list for this batch is missing." }, 500);
  const plan: MappedRow[] = JSON.parse(await planObj.text());

  const { count: alreadyCommitted } = await db
    .selectFrom("orders")
    .select(({ fn }) => fn.countAll<number>().as("count"))
    .where("source_import_batch_id", "=", batchId)
    .executeTakeFirstOrThrow();

  if (alreadyCommitted >= plan.length) {
    if (batch.status === "VALIDATING") await finalizeBatch(db, batchId, plan.length, batch.duplicate_rows);
    return c.json({ committed: alreadyCommitted, total: plan.length, done: true });
  }

  const rowsThisChunk = plan.slice(alreadyCommitted, alreadyCommitted + COMMIT_CHUNK_SIZE);
  const nowIso = new Date().toISOString();
  const orderIdByContract = new Map<string, string>();

  const orderInsertQueries = rowsThisChunk.map((r) => {
    const id = crypto.randomUUID();
    orderIdByContract.set(r.contractNumber, id);
    return db
      .insertInto("orders")
      .values({
        id,
        contract_number: r.contractNumber,
        ...r.order,
        source_import_batch_id: batchId,
        source_row_number: r.sourceRowNumber,
        raw_source_row: JSON.stringify({ sourceSheet: r.sourceSheet, ...r.rawSourceRow }),
      })
      .compile();
  });

  const shipmentInsertQueries = rowsThisChunk
    .filter((r) => r.shipment)
    .map((r) =>
      db
        .insertInto("shipments")
        .values({
          id: crypto.randomUUID(),
          order_id: orderIdByContract.get(r.contractNumber)!,
          provider: "MANUAL",
          tracking_number: r.shipment!.tracking_number,
          normalized_status: r.shipment!.normalized_status,
          label_created_at: r.shipment!.label_created_at,
          last_synced_at: nowIso,
        })
        .compile(),
    );

  try {
    await runAtomicBatch(c.env.DB, [...orderInsertQueries, ...shipmentInsertQueries]);
  } catch (err) {
    return c.json(
      { error: "CHUNK_FAILED", message: err instanceof Error ? err.message : "Could not commit this chunk. It's safe to retry." },
      500,
    );
  }

  const newCommitted = alreadyCommitted + rowsThisChunk.length;
  const done = newCommitted >= plan.length;

  await db.updateTable("import_batches").set({ imported_rows: newCommitted }).where("id", "=", batchId).execute();
  if (done) await finalizeBatch(db, batchId, plan.length, batch.duplicate_rows, c);

  return c.json({ committed: newCommitted, total: plan.length, done });
});

async function finalizeBatch(
  db: ReturnType<typeof getDb>,
  batchId: string,
  totalRows: number,
  duplicateRows: number,
  c?: Context<AppEnv>,
) {
  const nowIso = new Date().toISOString();
  await db
    .updateTable("import_batches")
    .set({ status: duplicateRows > 0 ? "IMPORTED_WITH_WARNINGS" : "IMPORTED", completed_at: nowIso })
    .where("id", "=", batchId)
    .execute();
  if (c) {
    await recordAudit(db, {
      userId: c.get("user").id,
      action: "MASTERLIST_IMPORT_COMPLETED",
      entityType: "IMPORT_BATCH",
      entityId: batchId,
      newValues: { totalRows },
      correlationId: c.get("correlationId"),
    });
  }
}
