import { Hono } from "hono";
import { getDb } from "../db/client";
import { runAtomicBatch, chunk } from "../db/batch";
import { uploadFile, deleteFile, sha256Hex, buildStorageKey } from "../lib/storage";
import { recordAudit } from "../lib/audit";
import { parseCetWorkbook, previewCetColumns, CetFileError, type ManualColumnMapping } from "../lib/cetParser";
import { validateCetRow, type ValidatedOrderInput } from "../lib/cetValidation";
import { dedupeInFile } from "../lib/dedupe";
import { pickEffectiveHoldRule, eligibleShipAtInstant } from "../lib/holdEngine";
import { currentCentralDateKey } from "../lib/centralTime";
import { requireAuth, requireRole, type AppEnv } from "../middleware/auth";
import type { NewOrder, NewImportIssue, ImportMode, OrderCategory, OrderStatus } from "../db/types";

export const importsRoutes = new Hono<AppEnv>();
importsRoutes.use("*", requireAuth);

const ALLOWED_EXTENSIONS = [".xlsx", ".csv"];
const MAX_FILE_BYTES = 25 * 1024 * 1024; // sanity guard, not a spec-mandated number

type NewImportIssueFields = Omit<NewImportIssue, "id" | "created_at">;

/**
 * Dry-run column detection, called before the real upload so the frontend
 * can show a mapping step only when needed — never touches the DB or R2.
 * Lets a file whose columns are named differently than the real CET
 * samples (e.g. "Order Number" instead of "Contract No.") still be
 * imported, once the user confirms which of their own columns is which,
 * rather than hard-rejecting it outright.
 */
importsRoutes.post("/cet/detect-columns", async (c) => {
  const body = await c.req.parseBody().catch(() => null);
  const file = body?.["file"];
  if (!(file instanceof File)) {
    return c.json({ error: "INVALID_INPUT", message: "A file upload named 'file' is required." }, 400);
  }

  const filename = file.name || "upload";
  const ext = filename.slice(filename.lastIndexOf(".")).toLowerCase();
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    return c.json(
      { error: "UNSAFE_FILE", message: `File type "${ext}" is not supported. Only .xlsx and .csv are accepted.` },
      400,
    );
  }
  if (file.size > MAX_FILE_BYTES) {
    return c.json({ error: "FILE_TOO_LARGE", message: "File exceeds the maximum allowed size." }, 400);
  }

  try {
    const buffer = await file.arrayBuffer();
    const preview = previewCetColumns(buffer);
    return c.json(preview);
  } catch (err) {
    const code = err instanceof CetFileError ? err.code : "UNSAFE_FILE";
    const message = err instanceof Error ? err.message : "Failed to read file.";
    return c.json({ error: code, message }, 400);
  }
});

importsRoutes.post("/cet", async (c) => {
  const user = c.get("user");
  const db = getDb(c.env.DB);
  const correlationId = c.get("correlationId");

  const body = await c.req.parseBody().catch(() => null);
  const file = body?.["file"];
  if (!(file instanceof File)) {
    return c.json({ error: "INVALID_INPUT", message: "A file upload named 'file' is required." }, 400);
  }

  const importMode: ImportMode = body?.["import_mode"] === "HISTORICAL_BACKFILL" ? "HISTORICAL_BACKFILL" : "OPERATIONAL";
  const confirmDuplicateFile = body?.["confirm_duplicate_file"] === "true";

  if (importMode === "HISTORICAL_BACKFILL" && user.role !== "ADMIN") {
    return c.json({ error: "FORBIDDEN", message: "Only an admin can use historical backfill mode." }, 403);
  }

  // Required: which CET file this is (plain "SMART FILE" vs "Legacy Link -
  // SMART FILE") determines the category every order from it inherits —
  // not something derivable from the row data itself (both file formats
  // have identical columns).
  const category: OrderCategory | null =
    body?.["category"] === "SMART" ? "SMART" : body?.["category"] === "LEGACY" ? "LEGACY" : null;
  if (!category) {
    return c.json({ error: "INVALID_INPUT", message: "category ('SMART' or 'LEGACY') is required." }, 400);
  }

  const filename = file.name || "upload";
  const ext = filename.slice(filename.lastIndexOf(".")).toLowerCase();
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    return c.json(
      { error: "UNSAFE_FILE", message: `File type "${ext}" is not supported. Only .xlsx and .csv are accepted.` },
      400,
    );
  }
  if (file.size > MAX_FILE_BYTES) {
    return c.json({ error: "FILE_TOO_LARGE", message: "File exceeds the maximum allowed size." }, 400);
  }

  const buffer = await file.arrayBuffer();
  const fileHash = await sha256Hex(buffer);

  const priorBatch = await db
    .selectFrom("import_batches")
    .select(["id", "original_filename", "uploaded_at", "status"])
    .where("file_hash", "=", fileHash)
    .orderBy("uploaded_at", "desc")
    .executeTakeFirst();

  if (priorBatch && !confirmDuplicateFile) {
    return c.json(
      {
        error: "DUPLICATE_FILE",
        message: "This exact file was already uploaded. Re-submit with confirm_duplicate_file=true to proceed anyway.",
        priorBatch,
      },
      409,
    );
  }

  // Store the original file before parsing so even a rejected file's bytes
  // are preserved for audit (spec §7.2).
  const importBatchId = crypto.randomUUID();
  const storageKey = buildStorageKey("cet-uploads", importBatchId, filename);
  await uploadFile(c.env.FILES, storageKey, buffer);

  let columnMapping: ManualColumnMapping | undefined;
  const rawMapping = body?.["column_mapping"];
  if (typeof rawMapping === "string" && rawMapping) {
    try {
      const parsed = JSON.parse(rawMapping);
      if (parsed && typeof parsed === "object") columnMapping = parsed as ManualColumnMapping;
    } catch {
      return c.json({ error: "INVALID_INPUT", message: "column_mapping must be valid JSON." }, 400);
    }
  }

  let parseResult;
  try {
    parseResult = parseCetWorkbook(buffer, columnMapping);
  } catch (err) {
    const code = err instanceof CetFileError ? err.code : "UNSAFE_FILE";
    const message = err instanceof Error ? err.message : "Failed to parse file.";

    await db
      .insertInto("import_batches")
      .values({
        id: importBatchId,
        import_mode: importMode,
        category,
        original_filename: filename,
        file_hash: fileHash,
        storage_location: storageKey,
        uploaded_by: user.id,
        status: "REJECTED",
        total_rows: 0,
        prior_batch_id: priorBatch?.id ?? null,
        completed_at: new Date().toISOString(),
      })
      .execute();

    await recordAudit(db, {
      userId: user.id,
      action: "CET_IMPORT_REJECTED",
      entityType: "IMPORT_BATCH",
      entityId: importBatchId,
      reason: message,
      correlationId,
    });

    return c.json({ error: code, message, importBatchId }, 400);
  }

  const holdRules = await db.selectFrom("hold_rules").selectAll().where("active", "=", 1).execute();
  const activeStates = new Set(holdRules.map((r) => r.state));

  const validated: Array<{ rowNumber: number; contractNumber: string; value: ValidatedOrderInput }> = [];
  const blockingIssues: NewImportIssueFields[] = [];

  for (const row of parseResult.rows) {
    const result = validateCetRow(row, activeStates);
    if (result.ok) {
      validated.push({ rowNumber: row.rowNumber, contractNumber: result.value.contractNumber, value: result.value });
    } else {
      for (const issue of result.issues) {
        blockingIssues.push({
          import_batch_id: importBatchId,
          row_number: row.rowNumber,
          contract_number: row.contractNumber || null,
          field_name: issue.fieldName,
          issue_code: issue.issueCode,
          severity: "HIGH",
          message: issue.message,
          incoming_value: issue.incomingValue,
          existing_order_id: null,
          resolved_at: null,
          resolved_by: null,
          resolution_notes: null,
        });
      }
    }
  }

  const totalRows = parseResult.rows.length;

  if (blockingIssues.length > 0) {
    // All-or-nothing (spec §7.2): a missing/invalid required field rejects
    // the complete file. Zero orders imported.
    const issueInserts = blockingIssues.map((issue) =>
      db
        .insertInto("import_issues")
        .values({ id: crypto.randomUUID(), ...issue })
        .compile(),
    );
    const batchInsert = db
      .insertInto("import_batches")
      .values({
        id: importBatchId,
        import_mode: importMode,
        category,
        original_filename: filename,
        file_hash: fileHash,
        storage_location: storageKey,
        uploaded_by: user.id,
        status: "REJECTED",
        total_rows: totalRows,
        error_rows: blockingIssues.length,
        prior_batch_id: priorBatch?.id ?? null,
        completed_at: new Date().toISOString(),
      })
      .compile();

    await runAtomicBatch(c.env.DB, [batchInsert, ...issueInserts]);

    await recordAudit(db, {
      userId: user.id,
      action: "CET_IMPORT_REJECTED",
      entityType: "IMPORT_BATCH",
      entityId: importBatchId,
      newValues: { totalRows, errorRows: blockingIssues.length },
      correlationId,
    });

    return c.json(
      {
        importBatchId,
        status: "REJECTED",
        totalRows,
        importedRows: 0,
        duplicateRows: 0,
        errorRows: blockingIssues.length,
        issues: blockingIssues,
      },
      422,
    );
  }

  const dedupeResult = dedupeInFile(validated);
  const canonicalRows = dedupeResult.canonical;

  const existingContractNumbers = new Set<string>();
  for (const group of chunk(
    canonicalRows.map((r) => r.contractNumber),
    200,
  )) {
    if (group.length === 0) continue;
    const existing = await db.selectFrom("orders").select("contract_number").where("contract_number", "in", group).execute();
    for (const e of existing) existingContractNumbers.add(e.contract_number);
  }

  const newRows = canonicalRows.filter((r) => !existingContractNumbers.has(r.contractNumber));
  const existingDuplicateRows = canonicalRows.filter((r) => existingContractNumbers.has(r.contractNumber));

  const nowIso = new Date().toISOString();
  const todayKey = currentCentralDateKey();

  const orderInserts: NewOrder[] = [];
  let immediateQueueRows = 0;
  let heldRows = 0;

  for (const r of newRows) {
    const v = r.value;
    const rule = importMode === "HISTORICAL_BACKFILL" ? null : pickEffectiveHoldRule(holdRules, v.state, todayKey);
    const holdDays = importMode === "HISTORICAL_BACKFILL" ? 0 : (rule?.nominal_business_days ?? 0);
    const eligibleShipAt = eligibleShipAtInstant(v.saleEntryDate, holdDays).toISOString();

    let orderStatus: OrderStatus;
    let queueEnteredAt: string | null = null;

    if (importMode === "HISTORICAL_BACKFILL") {
      orderStatus = "HISTORICAL_UNRECONCILED";
    } else if (holdDays <= 0) {
      orderStatus = "READY_TO_SHIP";
      queueEnteredAt = nowIso;
      immediateQueueRows += 1;
    } else {
      orderStatus = "ON_HOLD";
      heldRows += 1;
    }

    const sourceRow = parseResult.rows.find((pr) => pr.rowNumber === r.rowNumber);

    orderInserts.push({
      id: crypto.randomUUID(),
      contract_number: v.contractNumber,
      sale_date: v.saleDate,
      sale_entry_date: v.saleEntryDate,
      purchaser_name: v.purchaserName || null,
      primary_street_address: v.primaryStreetAddress || null,
      secondary_address: v.secondaryAddress || null,
      city: v.city || null,
      state_raw: v.stateRaw || null,
      state: v.state,
      zip: v.zip || null,
      primary_phone_raw: v.primaryPhoneRaw || null,
      primary_phone_normalized: v.primaryPhoneNormalized || null,
      email_raw: v.emailRaw || null,
      email_normalized: v.emailNormalized || null,
      beneficiary_name: v.beneficiaryName || null,
      beneficiary_last_name: v.beneficiaryLastName || null,
      beneficiary_first_name: v.beneficiaryFirstName || null,
      beneficiary_middle_name: v.beneficiaryMiddleName || null,
      beneficiary_prefix: v.beneficiaryPrefix || null,
      sales_type_cd: v.salesTypeCd || null,
      sales_status_cd: v.salesStatusCd || null,
      sales_need_type_cd: v.salesNeedTypeCd || null,
      special_comments: v.specialComments || null,
      shipping_recipient_name: v.shippingRecipientName,
      shipping_recipient_source: v.shippingRecipientSource,
      hold_rule_id: rule?.id ?? null,
      hold_days_applied: holdDays,
      eligible_ship_at: eligibleShipAt,
      queue_entered_at: queueEnteredAt,
      order_status: orderStatus,
      import_mode: importMode,
      category,
      source_import_batch_id: importBatchId,
      source_row_number: r.rowNumber,
      raw_source_row: JSON.stringify(sourceRow?.rawSourceRow ?? {}),
    });
  }

  const issueRows: NewImportIssueFields[] = [];

  for (const d of dedupeResult.duplicates) {
    issueRows.push({
      import_batch_id: importBatchId,
      row_number: d.row.rowNumber,
      contract_number: d.row.contractNumber,
      field_name: null,
      issue_code: d.issueCode,
      severity: d.issueCode === "CONFLICTING_DUPLICATE" ? "HIGH" : "MEDIUM",
      message:
        d.issueCode === "CONFLICTING_DUPLICATE"
          ? `Row ${d.row.rowNumber} repeats Contract Number ${d.row.contractNumber} from row ${d.conflictsWithRowNumber} with different data. The first occurrence was kept.`
          : `Row ${d.row.rowNumber} repeats Contract Number ${d.row.contractNumber} from row ${d.conflictsWithRowNumber}. Skipped.`,
      incoming_value: null,
      existing_order_id: null,
      resolved_at: null,
      resolved_by: null,
      resolution_notes: null,
    });
  }

  for (const r of existingDuplicateRows) {
    issueRows.push({
      import_batch_id: importBatchId,
      row_number: r.rowNumber,
      contract_number: r.contractNumber,
      field_name: null,
      issue_code: "DUPLICATE_EXISTING_ORDER",
      severity: "MEDIUM",
      message: `Contract Number ${r.contractNumber} already exists. The existing order was preserved; this row was not imported.`,
      incoming_value: null,
      existing_order_id: null,
      resolved_at: null,
      resolved_by: null,
      resolution_notes: null,
    });
  }

  const status = issueRows.length > 0 ? "IMPORTED_WITH_WARNINGS" : "IMPORTED";

  const batchInsert = db
    .insertInto("import_batches")
    .values({
      id: importBatchId,
      import_mode: importMode,
      category,
      original_filename: filename,
      file_hash: fileHash,
      storage_location: storageKey,
      uploaded_by: user.id,
      status,
      total_rows: totalRows,
      imported_rows: orderInserts.length,
      duplicate_rows: dedupeResult.duplicates.length + existingDuplicateRows.length,
      error_rows: 0,
      immediate_queue_rows: immediateQueueRows,
      held_rows: heldRows,
      prior_batch_id: priorBatch?.id ?? null,
      completed_at: nowIso,
    })
    .compile();

  // One statement per row (matches Cloudflare's own documented D1 bulk-insert
  // pattern) rather than chunked multi-row VALUES — the multi-row shape hit
  // an unexplained "too many SQL variables" error inside a batch() call even
  // at a param count (~280) far below SQLite's normal 999 limit.
  const orderInsertQueries = orderInserts.map((order) => db.insertInto("orders").values(order).compile());
  const issueInsertQueries = issueRows.map((issue) =>
    db
      .insertInto("import_issues")
      .values({ id: crypto.randomUUID(), ...issue })
      .compile(),
  );

  try {
    await runAtomicBatch(c.env.DB, [batchInsert, ...orderInsertQueries, ...issueInsertQueries]);
  } catch (err) {
    // The batch above is all-or-nothing, so nothing from it — including the
    // import_batches row itself — actually persisted. Record a fresh FAILED
    // row as its own standalone (non-batched) statement rather than trying
    // to UPDATE a row that was never created.
    await db
      .insertInto("import_batches")
      .values({
        id: importBatchId,
        import_mode: importMode,
        category,
        original_filename: filename,
        file_hash: fileHash,
        storage_location: storageKey,
        uploaded_by: user.id,
        status: "FAILED",
        total_rows: totalRows,
        prior_batch_id: priorBatch?.id ?? null,
        completed_at: new Date().toISOString(),
      })
      .execute()
      .catch(() => {});

    await recordAudit(db, {
      userId: user.id,
      action: "CET_IMPORT_FAILED",
      entityType: "IMPORT_BATCH",
      entityId: importBatchId,
      reason: err instanceof Error ? err.message : String(err),
      correlationId,
    });

    return c.json({ error: "IMPORT_FAILED", message: "The import could not be committed. Please retry." }, 500);
  }

  await recordAudit(db, {
    userId: user.id,
    action: "CET_IMPORT_COMPLETED",
    entityType: "IMPORT_BATCH",
    entityId: importBatchId,
    newValues: {
      totalRows,
      importedRows: orderInserts.length,
      duplicateRows: issueRows.length,
      immediateQueueRows,
      heldRows,
      importMode,
    },
    correlationId,
  });

  return c.json({
    importBatchId,
    status,
    totalRows,
    importedRows: orderInserts.length,
    duplicateRows: dedupeResult.duplicates.length + existingDuplicateRows.length,
    errorRows: 0,
    immediateQueueRows,
    heldRows,
  });
});

importsRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  const batches = await db.selectFrom("import_batches").selectAll().orderBy("uploaded_at", "desc").limit(50).execute();
  return c.json(batches);
});

importsRoutes.get("/:importId", async (c) => {
  const db = getDb(c.env.DB);
  const batch = await db
    .selectFrom("import_batches")
    .selectAll()
    .where("id", "=", c.req.param("importId"))
    .executeTakeFirst();
  if (!batch) return c.json({ error: "NOT_FOUND" }, 404);
  return c.json(batch);
});

importsRoutes.get("/:importId/issues", async (c) => {
  const db = getDb(c.env.DB);
  const issues = await db
    .selectFrom("import_issues")
    .selectAll()
    .where("import_batch_id", "=", c.req.param("importId"))
    .orderBy("row_number")
    .execute();
  return c.json(issues);
});

/**
 * Cascading delete of an entire import batch and every order it produced.
 * Blocked outright (409) if ANY of those orders already has a real
 * shipment/label — the same "before a label is created" line the customer
 * portal uses for its own cancel-shipment rule (CLAUDE.md). Once a label
 * exists, that order has real-world fulfillment history and can't be
 * silently erased; void the shipping batch or handle it manually instead.
 */
importsRoutes.delete("/:importId", requireRole("ADMIN"), async (c) => {
  const db = getDb(c.env.DB);
  const importId = c.req.param("importId");
  if (!importId) return c.json({ error: "INVALID_INPUT" }, 400);

  const batch = await db.selectFrom("import_batches").selectAll().where("id", "=", importId).executeTakeFirst();
  if (!batch) return c.json({ error: "NOT_FOUND" }, 404);

  const orders = await db
    .selectFrom("orders")
    .select(["id", "contract_number"])
    .where("source_import_batch_id", "=", importId)
    .execute();
  const orderIds = orders.map((o) => o.id);

  if (orderIds.length > 0) {
    const blocking: { contract_number: string }[] = [];
    for (const group of chunk(orderIds, 200)) {
      const rows = await db
        .selectFrom("shipments")
        .innerJoin("orders", "orders.id", "shipments.order_id")
        .select("orders.contract_number")
        .where("shipments.order_id", "in", group)
        .execute();
      blocking.push(...rows);
    }
    if (blocking.length > 0) {
      return c.json(
        {
          error: "ORDERS_ALREADY_SHIPPED",
          message: `Cannot delete: ${blocking.length} order(s) in this batch already have a shipping label/tracking record. Void the shipping batch or resolve those orders individually first.`,
          contractNumbers: blocking.map((b) => b.contract_number),
        },
        409,
      );
    }
  }

  const affectedShippingBatchIds = new Set<string>();
  if (orderIds.length > 0) {
    for (const group of chunk(orderIds, 200)) {
      const rows = await db
        .selectFrom("shipping_batch_orders")
        .select("shipping_batch_id")
        .where("order_id", "in", group)
        .execute();
      for (const r of rows) affectedShippingBatchIds.add(r.shipping_batch_id);
    }
  }

  const deleteQueries = [
    ...chunk(orderIds, 200).map((group) =>
      db.deleteFrom("shipping_batch_orders").where("order_id", "in", group).compile(),
    ),
    ...chunk(orderIds, 200).map((group) =>
      db.updateTable("import_issues").set({ existing_order_id: null }).where("existing_order_id", "in", group).compile(),
    ),
    db.updateTable("import_batches").set({ prior_batch_id: null }).where("prior_batch_id", "=", importId).compile(),
    db.deleteFrom("import_issues").where("import_batch_id", "=", importId).compile(),
    db.deleteFrom("orders").where("source_import_batch_id", "=", importId).compile(),
    db.deleteFrom("import_batches").where("id", "=", importId).compile(),
  ];

  try {
    await runAtomicBatch(c.env.DB, deleteQueries);
  } catch (err) {
    return c.json(
      { error: "DELETE_FAILED", message: err instanceof Error ? err.message : "Could not delete this import batch." },
      500,
    );
  }

  for (const shippingBatchId of affectedShippingBatchIds) {
    const { count } = await db
      .selectFrom("shipping_batch_orders")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .where("shipping_batch_id", "=", shippingBatchId)
      .executeTakeFirstOrThrow();
    await db.updateTable("shipping_batches").set({ order_count: count }).where("id", "=", shippingBatchId).execute();
  }

  await deleteFile(c.env.FILES, batch.storage_location).catch(() => {});

  const user = c.get("user");
  await recordAudit(db, {
    userId: user.id,
    action: "IMPORT_BATCH_DELETED",
    entityType: "IMPORT_BATCH",
    entityId: importId,
    previousValues: { batch, deletedOrders: orders },
    correlationId: c.get("correlationId"),
  });

  return c.json({ deleted: true, deletedOrderCount: orderIds.length });
});
