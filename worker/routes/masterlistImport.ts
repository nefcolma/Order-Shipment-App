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
 * At real-world scale (~65k rows) this can't be inserted in one request, so
 * commit is split: POST /preview parses the whole file once (fast — a real
 * 8.7MB/29-sheet file parses in ~3s once XLSX.read is scoped to just the 3
 * target sheets) and writes the deduped row list to R2 as multiple ~5k-row
 * chunk files rather than one giant blob — a real run produced a ~97MB
 * single JSON plan, well past a Worker isolate's memory budget to hold at
 * once, and (the actual cause of the first production 503) commit-chunk was
 * re-downloading and re-parsing that entire 97MB blob on every single
 * ~500-row commit call. POST /:batchId/commit-chunk now fetches only the one
 * relevant storage chunk per call, inserts ~500 rows, and is safe to call
 * repeatedly until it reports `done`, since the already-committed count is
 * derived from a live COUNT(*) against `orders` rather than kept in memory —
 * a dropped connection just means resuming from where it left off, not
 * restarting.
 */
export const masterlistImportRoutes = new Hono<AppEnv>();
masterlistImportRoutes.use("*", requireAuth, requireRole("ADMIN"));

const ALLOWED_EXTENSIONS = [".xlsx"];
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const COMMIT_CHUNK_SIZE = 500;
// Plan rows are stored in R2 as multiple ~5k-row files instead of one giant
// blob (a real ~65k-row file produced a ~97MB single JSON string — comfortably
// over a Worker isolate's memory budget to hold at once, and commit-chunk was
// re-downloading and re-parsing that entire blob on every single ~500-row
// commit call). Kept a clean multiple of COMMIT_CHUNK_SIZE so a commit chunk
// never has to span two storage chunks.
const STORAGE_CHUNK_SIZE = 5000;

function planChunkStorageKey(batchId: string, chunkIndex: number): string {
  return buildStorageKey("masterlist-uploads", batchId, `plan-chunk-${chunkIndex}.json`);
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

  // Against-existing dedup: at this app's scale, "orders" is always far
  // smaller than an incoming file (even after this backfill it stays in the
  // tens of thousands), so pulling every existing contract_number once and
  // checking membership in JS is both simpler and far fewer round trips than
  // chunking the file's own rows into hundreds of "IN (...)" queries.
  const existingRows = await db.selectFrom("orders").select("contract_number").execute();
  const existingContractNumbers = new Set(existingRows.map((r) => r.contract_number));

  const newRows: MappedRow[] = parseResult.rows.filter((r) => !existingContractNumbers.has(r.contractNumber));
  const existingDuplicateCount = parseResult.rows.length - newRows.length;

  const storageKey = buildStorageKey("masterlist-uploads", importBatchId, filename);
  await uploadFile(c.env.FILES, storageKey, buffer);

  const planChunks = chunk(newRows, STORAGE_CHUNK_SIZE);
  for (let i = 0; i < planChunks.length; i++) {
    await uploadFile(
      c.env.FILES,
      planChunkStorageKey(importBatchId, i),
      new TextEncoder().encode(JSON.stringify(planChunks[i])),
      "application/json",
    );
  }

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

  const { count: alreadyCommitted } = await db
    .selectFrom("orders")
    .select(({ fn }) => fn.countAll<number>().as("count"))
    .where("source_import_batch_id", "=", batchId)
    .executeTakeFirstOrThrow();

  const totalRows = batch.total_rows;
  if (alreadyCommitted >= totalRows) {
    if (batch.status === "VALIDATING") await finalizeBatch(db, batchId, totalRows, batch.duplicate_rows);
    return c.json({ committed: alreadyCommitted, total: totalRows, done: true });
  }

  // Only the one ~5k-row storage chunk this call actually needs is fetched —
  // never the full plan (see STORAGE_CHUNK_SIZE's comment above).
  const storageChunkIndex = Math.floor(alreadyCommitted / STORAGE_CHUNK_SIZE);
  const offsetWithinChunk = alreadyCommitted % STORAGE_CHUNK_SIZE;
  const planChunkObj = await downloadFile(c.env.FILES, planChunkStorageKey(batchId, storageChunkIndex));
  if (!planChunkObj) return c.json({ error: "PLAN_MISSING", message: "The prepared row list for this batch is missing." }, 500);
  const planChunkRows: MappedRow[] = JSON.parse(await planChunkObj.text());

  const rowsThisChunk = planChunkRows.slice(offsetWithinChunk, offsetWithinChunk + COMMIT_CHUNK_SIZE);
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
  const done = newCommitted >= totalRows;

  await db.updateTable("import_batches").set({ imported_rows: newCommitted }).where("id", "=", batchId).execute();
  if (done) await finalizeBatch(db, batchId, totalRows, batch.duplicate_rows, c);

  return c.json({ committed: newCommitted, total: totalRows, done });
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
