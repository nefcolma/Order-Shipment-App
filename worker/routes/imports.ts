import { Hono } from "hono";
import { getDb } from "../db/client";
import { runAtomicBatch, chunk } from "../db/batch";
import { uploadFile, deleteFile, sha256Hex, buildStorageKey } from "../lib/storage";
import { recordAudit } from "../lib/audit";
import { parseCetWorkbook, previewCetColumns, CetFileError, type ManualColumnMapping } from "../lib/cetParser";
import { validateCetRow, type ValidatedOrderInput } from "../lib/cetValidation";
import { dedupeInFile } from "../lib/dedupe";
import {
  addressesDiffer,
  conflictKey,
  incomingMatchesExisting,
  loadKnownConflictKeys,
  serializeIncoming,
  type NameConflictIncoming,
} from "../lib/nameConflicts";
import { pickEffectiveHoldRule, computeHoldOutcome, DEFAULT_AUTO_HOLD_BUSINESS_DAYS, type HoldRuleLike } from "../lib/holdEngine";
import { currentCentralDateKey } from "../lib/centralTime";
import { loadExistingOrderContext } from "../lib/existingOrderContext";
import { ensureActiveHoldRuleForState } from "./admin/holdRules";
import { requireAuth, requireRole, type AppEnv } from "../middleware/auth";
import type { NewOrder, NewImportIssue, ImportMode, OrderCategory } from "../db/types";

export const importsRoutes = new Hono<AppEnv>();

importsRoutes.use("*", requireAuth);

const ALLOWED_EXTENSIONS = [".xlsx", ".xls", ".csv"];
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
      { error: "UNSAFE_FILE", message: `File type "${ext}" is not supported. Only .xlsx, .xls, and .csv are accepted.` },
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
      { error: "UNSAFE_FILE", message: `File type "${ext}" is not supported. Only .xlsx, .xls, and .csv are accepted.` },
      400,
    );
  }
  if (file.size > MAX_FILE_BYTES) {
    return c.json({ error: "FILE_TOO_LARGE", message: "File exceeds the maximum allowed size." }, 400);
  }

  const buffer = await file.arrayBuffer();
  const fileHash = await sha256Hex(buffer);

  // Only a genuinely successful prior import counts as "already uploaded"
  // — a REJECTED (or FAILED) batch imported zero orders, so there's
  // nothing real to accidentally duplicate by trying the same file again.
  // 2026-09-01 explicit fix: before this, a file that failed for a reason
  // unrelated to its own contents (e.g. the NO_HOLD_RULE-blocks-the-whole-
  // file bug fixed earlier the same week) would permanently register its
  // hash, so retrying the *identical, still-correct* file after the real
  // bug was fixed kept hitting this duplicate-file guard for no reason.
  const priorBatch = await db
    .selectFrom("import_batches")
    .select(["id", "original_filename", "uploaded_at", "status"])
    .where("file_hash", "=", fileHash)
    .where("status", "in", ["IMPORTED", "IMPORTED_WITH_WARNINGS"])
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

  // Also pulls each already-registered order's own name so the import
  // result can say *who* was duplicated, not just how many (2026-09-02
  // request) — the existing record's name is the useful one here, since
  // that's the order the uploader would go looking for.
  //
  // Chunked at 50, not 200: D1's real bound-parameter ceiling is around
  // ~100, far below SQLite's textbook 999 (see the `too many SQL
  // variables` notes in CLAUDE.md). At 200 this would have started failing
  // the moment a CET file carried more than ~100 rows — the real files run
  // 82 rows today, which is the only reason it hadn't broken yet.
  const existingContractNumbers = new Set<string>();
  const existingNameByContractNumber = new Map<string, string>();
  // 2026-10-14: also keep each existing order's id + every name field, so a
  // duplicate whose NAME differs can be recorded as a name conflict (staff
  // choose which to keep) instead of being discarded. See nameConflicts.ts.
  const existingByContractNumber = new Map<
    string,
    {
      id: string;
      deleted_at: string | null;
      shipping_recipient_name: string | null;
      purchaser_name: string | null;
      beneficiary_name: string | null;
      primary_street_address: string | null;
      city: string | null;
      state: string;
      zip: string | null;
    }
  >();
  for (const group of chunk(
    canonicalRows.map((r) => r.contractNumber),
    50,
  )) {
    if (group.length === 0) continue;
    const existing = await db
      .selectFrom("orders")
      .select([
        "id",
        "contract_number",
        "deleted_at",
        "purchaser_name",
        "shipping_recipient_name",
        "beneficiary_name",
        "primary_street_address",
        "city",
        "state",
        "zip",
      ])
      .where("contract_number", "in", group)
      .execute();
    for (const e of existing) {
      existingContractNumbers.add(e.contract_number);
      existingByContractNumber.set(e.contract_number, e);
      // The person the order ships to (Beneficiary-first since 2026-09-17),
      // not the purchaser — which is often a funeral-home staff member and
      // would read as the wrong person in the "who was skipped" list.
      const name = e.shipping_recipient_name || e.purchaser_name;
      if (name) existingNameByContractNumber.set(e.contract_number, name);
    }
  }

  const newRows = canonicalRows.filter((r) => !existingContractNumbers.has(r.contractNumber));
  const existingDuplicateRows = canonicalRows.filter((r) => existingContractNumbers.has(r.contractNumber));

  const nowIso = new Date().toISOString();
  const todayKey = currentCentralDateKey();

  // A state with no hold rule yet now gets one created automatically at
  // **1 nominal business day** (explicit user instruction, 2026-09-01)
  // instead of parking its orders as `pending_hold_rule_state` for an
  // ADMIN to resolve by hand. Originally asked for as 0 days; the user
  // revised it to 1 after I flagged that 0 would ship a brand-new state's
  // orders the same day, silently undoing the 2026-08-28 safeguard against
  // shipping before anyone confirms whether that state has a legally
  // required waiting period. 1 day keeps the orders ON_HOLD (holdDays > 0
  // takes the hold branch below) so they still surface as needing review,
  // while no longer blocking the import on an admin.
  //
  // Scoped to OPERATIONAL imports only: HISTORICAL_BACKFILL never computes
  // a hold period at all, so it has no business creating rules as a side
  // effect. The pending machinery itself is intentionally left in place
  // (holdEngine's sentinel, holdRelease's exclusion, the Hold Rules page's
  // "Pending states" card) — it still guards HISTORICAL_BACKFILL and the
  // orders parked before this change.
  const autoCreatedHoldRules: HoldRuleLike[] = [];

  if (importMode !== "HISTORICAL_BACKFILL") {
    const missingStates = [...new Set(newRows.filter((r) => !r.value.hasActiveHoldRule).map((r) => r.value.state))];
    for (const state of missingStates) {
      // Shared with the manual "Add Order" endpoint (worker/routes/
      // orders.ts) via ensureActiveHoldRuleForState — same auto-create
      // behavior, same audit action/reason text as before the extraction.
      const { rule, autoCreated } = await ensureActiveHoldRuleForState(db, state, todayKey, user.id, c.get("correlationId"), {
        action: "HOLD_RULE_AUTO_CREATED_FROM_IMPORT",
        reason: `State "${state}" appeared in a CET import with no hold rule configured — auto-created at ${DEFAULT_AUTO_HOLD_BUSINESS_DAYS} nominal business day(s) as a placeholder so the import isn't blocked. Its orders are ON_HOLD; review and set this state's real hold period on the Hold Rules page.`,
      });
      if (autoCreated) autoCreatedHoldRules.push(rule);
      activeStates.add(state);
    }
  }

  const effectiveHoldRules = [...holdRules, ...autoCreatedHoldRules];

  const orderInserts: NewOrder[] = [];
  let immediateQueueRows = 0;
  let heldRows = 0;
  const pendingHoldRuleStates = new Set<string>();
  const pendingHoldRuleRowNumbers: number[] = [];

  for (const r of newRows) {
    const v = r.value;
    // A state with no active hold rule yet is imported anyway (explicit
    // 2026-08-28 request — previously validateCetRow blocked the whole
    // file) but must never get a real hold period computed for it, since
    // there isn't one yet: parked ON_HOLD with pending_hold_rule_state set
    // and a far-future placeholder eligible_ship_at, so it's excluded both
    // by the midnight release Cron's own query (belt-and-suspenders, see
    // holdRelease.ts) and by this placeholder never being <= now. Resolved
    // later by POST /admin/hold-rules once someone sets that state's real
    // business-day count (worker/routes/admin/holdRules.ts).
    // `activeStates` now also carries any rule auto-created just above, so
    // a state that was unknown when validateCetRow ran is treated as
    // resolved here rather than falling into the pending branch.
    const hasActiveRule = importMode === "HISTORICAL_BACKFILL" || v.hasActiveHoldRule || activeStates.has(v.state);
    const rule = hasActiveRule && importMode !== "HISTORICAL_BACKFILL" ? pickEffectiveHoldRule(effectiveHoldRules, v.state, todayKey) : null;

    // Shared with the manual "Add Order" endpoint — see
    // worker/lib/holdEngine.ts's computeHoldOutcome doc comment for the
    // exact 3-way branch this replaced (byte-for-byte behavior preserved,
    // re-verified via a real local CET upload after this refactor).
    // Hold counts forward from the customer's Order Date (Sale Date), not
    // the day staff keyed the batch into CET (Sale Entry) — 2026-09-10, see
    // resolveHoldStartDateKey. Sale Date is nullable in the CET schema, so
    // fall back to Sale Entry (NOT NULL) when it's absent.
    const outcome = computeHoldOutcome({
      importMode,
      hasActiveRule,
      rule,
      state: v.state,
      holdStartDateKey: v.saleDate ?? v.saleEntryDate,
      nowIso,
    });
    const { holdDays, eligibleShipAt, orderStatus, queueEnteredAt, pendingHoldRuleState } = outcome;

    if (pendingHoldRuleState !== null) {
      heldRows += 1;
      pendingHoldRuleStates.add(v.state);
      pendingHoldRuleRowNumbers.push(r.rowNumber);
    } else if (orderStatus === "READY_TO_SHIP") {
      immediateQueueRows += 1;
    } else if (orderStatus === "ON_HOLD") {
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
      pending_hold_rule_state: pendingHoldRuleState,
    });
  }

  const issueRows: NewImportIssueFields[] = [];

  // Non-blocking now (see validateCetRow) — recorded here purely so the
  // "N order(s) imported, but state(s) X/Y are waiting on a hold rule"
  // notice has a real, queryable paper trail in import_issues too, not
  // just the response payload from this one request.
  for (const rowNumber of pendingHoldRuleRowNumbers) {
    const inserted = orderInserts.find((o) => o.source_row_number === rowNumber);
    if (!inserted) continue;
    issueRows.push({
      import_batch_id: importBatchId,
      row_number: rowNumber,
      contract_number: inserted.contract_number,
      field_name: "State",
      issue_code: "NO_HOLD_RULE",
      severity: "MEDIUM",
      message: `No active hold rule is configured for state "${inserted.state}" — order imported and held until one is set.`,
      incoming_value: inserted.state_raw,
      existing_order_id: null,
      resolved_at: null,
      resolved_by: null,
      resolution_notes: null,
    });
  }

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
          ? `${d.row.value.purchaserName || "Row " + d.row.rowNumber} (Contract Number ${d.row.contractNumber}) appears twice in this file — row ${d.row.rowNumber} repeats row ${d.conflictsWithRowNumber} with different data. The first occurrence was kept.`
          : `${d.row.value.purchaserName || "Row " + d.row.rowNumber} (Contract Number ${d.row.contractNumber}) appears twice in this file — row ${d.row.rowNumber} repeats row ${d.conflictsWithRowNumber}. Skipped.`,
      incoming_value: null,
      existing_order_id: null,
      resolved_at: null,
      resolved_by: null,
      resolution_notes: null,
    });
  }

  // A duplicate Order Number is still never imported as a second order. But
  // when the incoming NAME or DELIVERY ADDRESS differs from what is on file,
  // the row is no longer thrown away: it's kept as an open
  // DUPLICATE_NAME_CONFLICT issue carrying the incoming names/address, so
  // staff can choose which record to keep from the Shipments page (2026-10-14
  // for names — real case: 810230003835 "Henley, Jill A" on file vs "Hensley,
  // Jill A" in a later file; widened to addresses 2026-10-15, because a row
  // re-sent with a corrected address looked exactly like a harmless re-send and
  // the correction was silently dropped). A difference staff already saw (open
  // or decided) is not raised again when the same file is re-uploaded, so a
  // "Keep current" decision sticks. The same person at the same address is
  // simply "identical" — nothing to choose.
  const knownConflictKeys =
    existingDuplicateRows.length > 0 ? await loadKnownConflictKeys(db) : new Set<string>();
  const nameConflictRows: Array<{
    contractNumber: string;
    existingName: string;
    incomingName: string;
    existingAddress: string;
    incomingAddress: string;
    differs: Array<"NAME" | "ADDRESS">;
    rowNumber: number;
  }> = [];
  const nameConflictRowNumbers = new Set<number>();
  // A difference that was already flagged earlier — not raised again, but must
  // not be reported as "identical" either.
  const alreadyFlaggedRowNumbers = new Set<number>();
  const oneLineAddress = (street: string | null, city: string | null) =>
    [street, city].map((p) => (p ?? "").trim()).filter(Boolean).join(", ") || "(none)";

  for (const r of existingDuplicateRows) {
    const existing = existingByContractNumber.get(r.contractNumber);
    const existingName = existingNameByContractNumber.get(r.contractNumber) ?? (r.value.purchaserName || "This order");
    const incomingName = r.value.shippingRecipientName;
    const live = existing !== undefined && existing.deleted_at === null;
    const nameDiffers = live && !incomingMatchesExisting(incomingName, existing);
    const addressDiffers =
      live &&
      addressesDiffer(existing, {
        primaryStreetAddress: r.value.primaryStreetAddress,
        city: r.value.city,
        zip: r.value.zip,
      });
    const differs = nameDiffers || addressDiffers;
    const key = existing
      ? conflictKey(existing.id, incomingName, r.value.primaryStreetAddress, r.value.city, r.value.zip)
      : "";
    const isConflict = differs && existing !== undefined && !knownConflictKeys.has(key);
    if (differs && !isConflict) alreadyFlaggedRowNumbers.add(r.rowNumber);

    if (isConflict && existing) {
      const incoming: NameConflictIncoming = {
        shippingRecipientName: incomingName,
        shippingRecipientSource: r.value.shippingRecipientSource,
        purchaserName: r.value.purchaserName,
        beneficiaryName: r.value.beneficiaryName,
        beneficiaryLastName: r.value.beneficiaryLastName,
        beneficiaryFirstName: r.value.beneficiaryFirstName,
        beneficiaryMiddleName: r.value.beneficiaryMiddleName,
        beneficiaryPrefix: r.value.beneficiaryPrefix,
        primaryStreetAddress: r.value.primaryStreetAddress,
        secondaryAddress: r.value.secondaryAddress,
        city: r.value.city,
        zip: r.value.zip,
        state: r.value.state,
      };
      // Guard against the same conflict appearing twice in one file.
      knownConflictKeys.add(key);
      nameConflictRowNumbers.add(r.rowNumber);
      // The name that conflicts is the SHIPPING RECIPIENT's — not the
      // purchaser the generic duplicate message above uses (often a
      // funeral-home staff member), which would read as the wrong person.
      const onFileName = existing.shipping_recipient_name || existingName;
      const differsList: Array<"NAME" | "ADDRESS"> = [...(nameDiffers ? (["NAME"] as const) : []), ...(addressDiffers ? (["ADDRESS"] as const) : [])];
      const existingAddress = oneLineAddress(existing.primary_street_address, existing.city);
      const incomingAddress = oneLineAddress(r.value.primaryStreetAddress, r.value.city);
      nameConflictRows.push({
        contractNumber: r.contractNumber,
        existingName: onFileName,
        incomingName,
        existingAddress,
        incomingAddress,
        differs: differsList,
        rowNumber: r.rowNumber,
      });
      const what =
        nameDiffers && addressDiffers
          ? `a different name ("${incomingName}") and a different delivery address (${incomingAddress}; on file: ${existingAddress})`
          : nameDiffers
            ? `a different name ("${incomingName}")`
            : `a different delivery address (${incomingAddress}; on file: ${existingAddress})`;
      issueRows.push({
        import_batch_id: importBatchId,
        row_number: r.rowNumber,
        contract_number: r.contractNumber,
        field_name: nameDiffers && addressDiffers ? "Name and address" : nameDiffers ? "Name" : "Address",
        issue_code: "DUPLICATE_NAME_CONFLICT",
        severity: "MEDIUM",
        message: `${onFileName} (Contract Number ${r.contractNumber}) is already registered, but this file carries ${what}. Neither was changed — review it on Shipments to choose which to keep.`,
        incoming_value: serializeIncoming(incoming),
        existing_order_id: existing.id,
        resolved_at: null,
        resolved_by: null,
        resolution_notes: null,
      });
      continue;
    }

    issueRows.push({
      import_batch_id: importBatchId,
      row_number: r.rowNumber,
      contract_number: r.contractNumber,
      field_name: null,
      issue_code: "DUPLICATE_EXISTING_ORDER",
      severity: "MEDIUM",
      message: alreadyFlaggedRowNumbers.has(r.rowNumber)
        ? `${existingName} (Contract Number ${r.contractNumber}) is already registered and this file carries a different name or address that was already flagged for review earlier. The existing order was preserved; this row was not imported.`
        : `${existingName} (Contract Number ${r.contractNumber}) is already registered and this row is identical. The existing order was preserved; this row was not imported.`,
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
      duplicateRows: dedupeResult.duplicates.length + existingDuplicateRows.length,
      immediateQueueRows,
      heldRows,
      importMode,
      pendingHoldRuleStates: [...pendingHoldRuleStates],
      autoCreatedHoldRuleStates: autoCreatedHoldRules.map((r) => r.state),
      nameConflicts: nameConflictRows.length,
    },
    correlationId,
  });

  // The order each already-registered row collided with, so staff see which
  // existing order it was — not just that "it's already registered".
  const existingOrderContext = await loadExistingOrderContext(
    db,
    existingDuplicateRows.map((r) => r.contractNumber),
  );

  return c.json({
    importBatchId,
    status,
    totalRows,
    importedRows: orderInserts.length,
    duplicateRows: dedupeResult.duplicates.length + existingDuplicateRows.length,
    errorRows: 0,
    immediateQueueRows,
    heldRows,
    // Non-empty only when this file included order(s) for a state with no
    // active hold rule yet — those orders were still imported (held,
    // never shippable) rather than rejecting the whole file; the frontend
    // uses this to prompt for each state's real hold period right away.
    // Since 2026-09-01 an OPERATIONAL import auto-creates a 0-day rule
    // instead, so this only ever fills for HISTORICAL_BACKFILL now.
    pendingHoldRuleStates: [...pendingHoldRuleStates],
    // States that had no hold rule and got one auto-created at the
    // placeholder period by this import — surfaced so staff can review
    // whether that state actually needs a real waiting period, rather than
    // the rule appearing silently.
    autoCreatedHoldRuleStates: autoCreatedHoldRules.map((r) => r.state),
    autoCreatedHoldRuleDays: DEFAULT_AUTO_HOLD_BUSINESS_DAYS,
    // Who was skipped, not just how many (2026-09-02 request). "already
    // registered" carries the *existing* order's stored name where we have
    // it, since that's the record the uploader would go looking for;
    // "twice in this file" carries the name off the uploaded row itself.
    duplicates: [
      ...existingDuplicateRows.map((r) => {
        const conflict = nameConflictRows.find((n) => n.rowNumber === r.rowNumber);
        return {
          contractNumber: r.contractNumber,
          name: conflict?.existingName ?? existingNameByContractNumber.get(r.contractNumber) ?? (r.value.purchaserName || null),
          // "NEEDS_REVIEW": already registered but the uploaded row differs in
          // name and/or address — kept for review, not discarded (see above).
          reason: (nameConflictRowNumbers.has(r.rowNumber) ? "NEEDS_REVIEW" : "ALREADY_REGISTERED") as
            | "NEEDS_REVIEW"
            | "ALREADY_REGISTERED",
          rowNumber: r.rowNumber,
          incomingName: conflict?.incomingName ?? null,
          // What differs, and both sides' address, for the "Needs review" list.
          differs: conflict?.differs ?? [],
          existingAddress: conflict?.existingAddress ?? null,
          incomingAddress: conflict?.incomingAddress ?? null,
          existingOrder: existingOrderContext.get(r.contractNumber) ?? null,
          // IDENTICAL: same person at the same address, nothing to choose.
          // ALREADY_FLAGGED: it differs, but staff already saw that difference
          // (open or decided). null for NEEDS_REVIEW (it has its own flow).
          detail: nameConflictRowNumbers.has(r.rowNumber)
            ? null
            : alreadyFlaggedRowNumbers.has(r.rowNumber)
              ? ("ALREADY_FLAGGED" as const)
              : ("IDENTICAL" as const),
        };
      }),
      ...dedupeResult.duplicates.map((d) => ({
        contractNumber: d.row.contractNumber,
        name: d.row.value.purchaserName || null,
        reason: "REPEATED_IN_FILE" as const,
        rowNumber: d.row.rowNumber,
        incomingName: null,
        differs: [] as Array<"NAME" | "ADDRESS">,
        existingAddress: null,
        incomingAddress: null,
        existingOrder: null,
        detail: null,
      })),
    ],
    nameConflictCount: nameConflictRows.length,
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

  // Duplicate-type issues also carry the order that is already in the system
  // (looked up by Contract Number, so batches imported before this existed get
  // it too) — the full context behind "already registered".
  const isDuplicate = (code: string) => code === "DUPLICATE_EXISTING_ORDER" || code === "DUPLICATE_NAME_CONFLICT";
  const context = await loadExistingOrderContext(
    db,
    issues.filter((i) => isDuplicate(i.issue_code) && i.contract_number).map((i) => i.contract_number as string),
  );
  return c.json(
    issues.map((i) => ({
      ...i,
      existingOrder: isDuplicate(i.issue_code) && i.contract_number ? (context.get(i.contract_number) ?? null) : null,
    })),
  );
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
