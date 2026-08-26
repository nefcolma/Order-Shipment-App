import { Hono } from "hono";
import { getDb } from "../db/client";
import { runAtomicBatch, chunk } from "../db/batch";
import { recordAudit } from "../lib/audit";
import type { MappedRow } from "../lib/masterlistImport";
import { requireAuth, requireRole, type AppEnv } from "../middleware/auth";

/**
 * Backfill import for the user's real "Smart Shipment Masterlist.xlsx" —
 * a separate pipeline from the real-CET importer (worker/routes/imports.ts).
 * ADMIN-only, matching the existing HISTORICAL_BACKFILL-mode restriction on
 * the CET importer — this always runs in that mode.
 *
 * This account is on Cloudflare's Free plan, which caps a single Worker
 * invocation at **10ms of CPU time** (confirmed via `wrangler tail` against
 * a real production 503 — "Worker exceeded CPU time limit" — and via
 * Cloudflare's docs; not configurable at all on the Free plan, unlike the
 * Paid plan's 30s default/5min max). Parsing a real ~65k-row XLSX file
 * measured ~3 real seconds even in plain Node — orders of magnitude over
 * budget no matter how the server-side code is optimized. So this route
 * does **no XLSX parsing at all** — `worker/lib/masterlistImport.ts`'s
 * `parseMasterlistWorkbook()` now runs client-side, in the browser (which
 * has no such limit), and only its `MappedRow` *type* is used here. The
 * server only ever receives small pre-parsed JSON chunks:
 *   POST /start — tiny JSON (filename/hash/total row count, all already
 *     known client-side), creates the import_batches row.
 *   POST /:batchId/commit-chunk — receives up to ~200 already-mapped rows
 *     at a time, does its own small existence check (scoped to just this
 *     chunk's contract numbers, not the whole file) and inserts the new
 *     ones. Stateless and idempotent per call — a retried chunk just finds
 *     its rows already exist and skips them, so the frontend can safely
 *     resume from the last successful chunk after any failure.
 *   POST /:batchId/finish — derives final created/duplicate counts from a
 *     live COUNT(*) against `orders` (authoritative, not client-reported)
 *     and marks the batch complete.
 */
export const masterlistImportRoutes = new Hono<AppEnv>();
masterlistImportRoutes.use("*", requireAuth, requireRole("ADMIN"));

const MAX_TOTAL_ROWS = 500_000;
const MAX_CHUNK_ROWS = 1_000;
// A single D1 batch() call has a real, undocumented-but-observed ceiling on
// total bound SQL parameters WAY below SQLite's textbook 999-per-statement
// limit — confirmed directly via wrangler tail against a real production
// failure: "D1_ERROR: too many SQL variables at offset 367" after roughly
// 9 rows' worth of a wide ~40-column orders insert (this project already
// documented a related D1 batch()-parameter quirk once before, for a
// different code shape — see CLAUDE.md). Each row's order+shipment inserts
// are sub-batched into small atomic groups instead of one call per HTTP
// chunk, with real margin below the observed failure point.
const D1_SUBBATCH_ROWS = 5;

masterlistImportRoutes.post("/start", async (c) => {
  const user = c.get("user");
  const db = getDb(c.env.DB);
  const correlationId = c.get("correlationId");

  const body = await c.req.json().catch(() => null);
  const filename = typeof body?.filename === "string" ? body.filename : null;
  const fileHash = typeof body?.fileHash === "string" ? body.fileHash : null;
  const totalRows = typeof body?.totalRows === "number" ? body.totalRows : null;
  if (!filename || !fileHash || totalRows === null || !Number.isFinite(totalRows) || totalRows < 0 || totalRows > MAX_TOTAL_ROWS) {
    return c.json({ error: "INVALID_INPUT", message: "filename, fileHash, and a valid totalRows are required." }, 400);
  }

  const importBatchId = crypto.randomUUID();
  await db
    .insertInto("import_batches")
    .values({
      id: importBatchId,
      import_mode: "HISTORICAL_BACKFILL",
      category: null,
      original_filename: filename,
      file_hash: fileHash,
      // No raw file is stored — parsing (and the only expensive work) now
      // happens entirely client-side, so the server never receives the
      // original bytes. The real file already lives permanently wherever
      // the user manages their own source files.
      storage_location: "CLIENT_SIDE_PARSED_NO_FILE_STORED",
      uploaded_by: user.id,
      status: "VALIDATING",
      total_rows: totalRows,
      duplicate_rows: 0,
    })
    .execute();

  await recordAudit(db, {
    userId: user.id,
    action: "MASTERLIST_IMPORT_STARTED",
    entityType: "IMPORT_BATCH",
    entityId: importBatchId,
    newValues: { filename, totalRows },
    correlationId,
  });

  return c.json({ importBatchId });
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

  const body = await c.req.json().catch(() => null);
  const rows: MappedRow[] | undefined = body?.rows;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > MAX_CHUNK_ROWS) {
    return c.json({ error: "INVALID_INPUT", message: `Body must include a 'rows' array of 1-${MAX_CHUNK_ROWS} items.` }, 400);
  }

  // Existence check scoped to just this chunk's own contract numbers — cheap
  // regardless of file size, unlike checking the whole file's rows at once.
  const contractNumbers = rows.map((r) => r.contractNumber);
  const existing = await db.selectFrom("orders").select("contract_number").where("contract_number", "in", contractNumbers).execute();
  const existingSet = new Set(existing.map((r) => r.contract_number));
  const newRows = rows.filter((r) => !existingSet.has(r.contractNumber));

  const nowIso = new Date().toISOString();

  // Sub-batched into small atomic groups (see D1_SUBBATCH_ROWS above) rather
  // than one runAtomicBatch call for the whole chunk. A group that fails
  // leaves earlier groups in this call already committed — safe, since a
  // client retry of the same HTTP chunk re-runs the existence check above
  // and only re-attempts rows that aren't there yet.
  for (const group of chunk(newRows, D1_SUBBATCH_ROWS)) {
    const orderIdByContract = new Map<string, string>();
    const queries = group.flatMap((r) => {
      const id = crypto.randomUUID();
      orderIdByContract.set(r.contractNumber, id);
      const orderQuery = db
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
      if (!r.shipment) return [orderQuery];
      const shipmentQuery = db
        .insertInto("shipments")
        .values({
          id: crypto.randomUUID(),
          order_id: id,
          provider: "MANUAL",
          tracking_number: r.shipment.tracking_number,
          normalized_status: r.shipment.normalized_status,
          label_created_at: r.shipment.label_created_at,
          last_synced_at: nowIso,
        })
        .compile();
      return [orderQuery, shipmentQuery];
    });

    try {
      await runAtomicBatch(c.env.DB, queries);
    } catch (err) {
      return c.json(
        { error: "CHUNK_FAILED", message: err instanceof Error ? err.message : "Could not commit this chunk. It's safe to retry." },
        500,
      );
    }
  }

  return c.json({ created: newRows.length, skippedExisting: rows.length - newRows.length });
});

masterlistImportRoutes.post("/:batchId/finish", async (c) => {
  const db = getDb(c.env.DB);
  const batchId = c.req.param("batchId");
  if (!batchId) return c.json({ error: "INVALID_INPUT" }, 400);

  const batch = await db.selectFrom("import_batches").selectAll().where("id", "=", batchId).executeTakeFirst();
  if (!batch) return c.json({ error: "NOT_FOUND" }, 404);

  // Authoritative, not client-reported: a live count of what this batch
  // actually created, regardless of retries along the way.
  const { count: createdCount } = await db
    .selectFrom("orders")
    .select(({ fn }) => fn.countAll<number>().as("count"))
    .where("source_import_batch_id", "=", batchId)
    .executeTakeFirstOrThrow();

  const duplicateRows = Math.max(batch.total_rows - createdCount, 0);
  const nowIso = new Date().toISOString();
  await db
    .updateTable("import_batches")
    .set({
      status: duplicateRows > 0 ? "IMPORTED_WITH_WARNINGS" : "IMPORTED",
      imported_rows: createdCount,
      duplicate_rows: duplicateRows,
      completed_at: nowIso,
    })
    .where("id", "=", batchId)
    .execute();

  await recordAudit(db, {
    userId: c.get("user").id,
    action: "MASTERLIST_IMPORT_COMPLETED",
    entityType: "IMPORT_BATCH",
    entityId: batchId,
    newValues: { totalRows: batch.total_rows, created: createdCount, duplicateRows },
    correlationId: c.get("correlationId"),
  });

  return c.json({ created: createdCount, duplicateRows, totalRows: batch.total_rows });
});
