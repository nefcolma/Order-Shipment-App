import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { api, ApiError } from "../lib/api";
import StatusBadge from "../components/StatusBadge";
import ExistingOrderCard, { type ExistingOrderInfo } from "../components/ExistingOrderCard";

interface ImportBatch {
  id: string;
  original_filename: string;
  status: string;
  import_mode: string;
  total_rows: number;
  imported_rows: number;
  duplicate_rows: number;
  error_rows: number;
  immediate_queue_rows: number;
  held_rows: number;
  uploaded_at: string;
}

interface ImportIssue {
  row_number: number;
  contract_number: string | null;
  field_name: string | null;
  issue_code: string;
  severity: string;
  message: string;
  /** For duplicate-type issues: the order that was already in the system. */
  existingOrder?: ExistingOrderInfo | null;
}

interface ColumnPreview {
  rawHeaders: string[];
  autoMatched: Record<string, string>;
  missingRequired: { key: string; displayName: string }[];
}

/** One skipped duplicate, as reported by POST /imports/cet. */
interface DuplicateDetail {
  contractNumber: string;
  name: string | null;
  reason: "ALREADY_REGISTERED" | "REPEATED_IN_FILE" | "NEEDS_REVIEW";
  rowNumber: number;
  /** Only set for NEEDS_REVIEW: what the uploaded row carried, and what differs. */
  incomingName: string | null;
  differs?: Array<"NAME" | "ADDRESS">;
  existingAddress?: string | null;
  incomingAddress?: string | null;
  /**
   * For ALREADY_REGISTERED: IDENTICAL = same person at the same address as the
   * order on file (nothing to choose); ALREADY_FLAGGED = it differs, but that
   * difference was already raised (or decided) earlier.
   */
  detail?: "IDENTICAL" | "ALREADY_FLAGGED" | null;
  /** The order that was already in the system under this Order Number. */
  existingOrder?: ExistingOrderInfo | null;
}

/**
 * Real CET files are always named "SMART FILE_..." or
 * "Legacy Link - SMART FILE_..." (CLAUDE.md's own documented convention) —
 * note the Legacy name still contains "SMART FILE" as a substring, so
 * "legacy" must be checked first or every Legacy file would misdetect as
 * Smart. Returns null for a filename that names neither (nothing to
 * auto-select or warn about, rather than guessing).
 *
 * 2026-09-11: real production orders were found imported as the wrong
 * category (a Legacy order recorded as Smart) — staff selecting the File
 * type dropdown by hand occasionally picks the wrong one. This drives both
 * the auto-select-on-file-choice below and the mismatch warning at submit.
 */
function detectCategoryFromFilename(filename: string): "SMART" | "LEGACY" | null {
  if (/legacy/i.test(filename)) return "LEGACY";
  if (/smart/i.test(filename)) return "SMART";
  return null;
}

export default function ImportsPage() {
  const { user } = useAuth();
  const [batches, setBatches] = useState<ImportBatch[] | null>(null);
  const [loadError, setLoadError] = useState(false);

  const [file, setFile] = useState<File | null>(null);
  const [importMode, setImportMode] = useState<"OPERATIONAL" | "HISTORICAL_BACKFILL">("OPERATIONAL");
  const [category, setCategory] = useState<"SMART" | "LEGACY">("SMART");
  // What the file's own name suggests, computed once per file selection —
  // compared against `category` (which the user can still change by hand)
  // to catch exactly the real bug this was built for: someone picks the
  // wrong File type from the dropdown despite the filename saying otherwise.
  const [detectedCategory, setDetectedCategory] = useState<"SMART" | "LEGACY" | null>(null);
  const [categoryMismatchConfirmed, setCategoryMismatchConfirmed] = useState(false);
  const categoryMismatch = detectedCategory !== null && detectedCategory !== category;
  const [confirmDuplicate, setConfirmDuplicate] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<Record<string, unknown> | null>(null);
  const [resultIssues, setResultIssues] = useState<ImportIssue[] | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [duplicateNotice, setDuplicateNotice] = useState<string | null>(null);

  const [openIssues, setOpenIssues] = useState<{ batchId: string; issues: ImportIssue[] } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ImportBatch | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  // The confirm panel renders after the (potentially long) Recent imports
  // table, so with enough history it opens off-screen with no visible
  // change at all — from the user's seat, clicking "Delete" looks like it
  // does nothing (2026-09-01: real report, confirmed the click handler
  // itself was working fine — this was a pure visibility bug). Scrolled
  // into view below instead of restructuring the panel's position.
  const deleteConfirmRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (pendingDelete) deleteConfirmRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [pendingDelete]);

  const [checkingColumns, setCheckingColumns] = useState(false);
  const [columnPreview, setColumnPreview] = useState<ColumnPreview | null>(null);
  const [mappingSelections, setMappingSelections] = useState<Record<string, string>>({});

  function loadBatches() {
    setLoadError(false);
    api
      .get<ImportBatch[]>("/imports")
      .then(setBatches)
      .catch(() => setLoadError(true));
  }

  useEffect(() => {
    loadBatches();
  }, []);

  function handleUpload(e: FormEvent) {
    e.preventDefault();
    void runUpload();
  }

  // Split from the form's onSubmit (same stale-closure reason the
  // duplicate-file "Upload anyway" button already documents below):
  // `bypassCategoryMismatch` lets the mismatch-warning button confirm and
  // proceed in one click, without waiting a render for
  // `categoryMismatchConfirmed` to actually update.
  async function runUpload(bypassCategoryMismatch?: boolean) {
    if (!file) return;
    // Real bug, 2026-09-11: some Legacy orders got imported as Smart
    // because the File type dropdown was left on (or switched to) the
    // wrong value. Block here — before even checking columns — unless the
    // mismatch was already explicitly confirmed for this exact selection.
    if (categoryMismatch && !categoryMismatchConfirmed && !bypassCategoryMismatch) return;
    setSubmitError(null);
    setDuplicateNotice(null);
    setResult(null);
    setResultIssues(null);
    setColumnPreview(null);

    // Dry-run column detection first — most files (matching the real CET
    // header names) skip straight to the real upload with no extra step;
    // only a file with differently-named columns needs the mapping below.
    setCheckingColumns(true);
    let preview: ColumnPreview;
    try {
      const detectForm = new FormData();
      detectForm.append("file", file);
      preview = await api.postForm<ColumnPreview>("/imports/cet/detect-columns", detectForm);
    } catch (err) {
      setSubmitError(err instanceof ApiError ? err.message : "Could not read this file.");
      setCheckingColumns(false);
      return;
    }
    setCheckingColumns(false);

    if (preview.missingRequired.length > 0) {
      setColumnPreview(preview);
      setMappingSelections({});
      return;
    }

    await submitImport();
  }

  // confirmDuplicateOverride is a real parameter, not just a fallback to
  // the confirmDuplicate *state* below — "Upload anyway" needs to send
  // this resubmission with the flag already true in the very same click,
  // and setState + immediately reading that state back in the same
  // handler is a classic stale-closure bug (the update isn't visible
  // until the next render). Found and fixed 2026-09-01: the previous
  // "Upload anyway" button only ever called setConfirmDuplicate(true) and
  // never actually resubmitted anything — clicking it visibly cleared the
  // warning banner but made no new request at all (confirmed against real
  // production: zero new import_batches rows after a real click).
  async function submitImport(columnMapping?: Record<string, string>, confirmDuplicateOverride?: boolean) {
    if (!file) return;
    setSubmitting(true);
    setSubmitError(null);
    setDuplicateNotice(null);
    setResult(null);
    setResultIssues(null);

    const form = new FormData();
    form.append("file", file);
    form.append("import_mode", importMode);
    form.append("category", category);
    if (confirmDuplicateOverride ?? confirmDuplicate) form.append("confirm_duplicate_file", "true");
    if (columnMapping) form.append("column_mapping", JSON.stringify(columnMapping));

    try {
      const res = await api.postForm<Record<string, unknown>>("/imports/cet", form);
      setResult(res);
      if (Array.isArray(res.issues)) setResultIssues(res.issues as ImportIssue[]);
      setConfirmDuplicate(false);
      setColumnPreview(null);
      loadBatches();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setDuplicateNotice(err.message);
      } else if (err instanceof ApiError && err.status === 422) {
        const body = err.body as { issues?: ImportIssue[] } | null;
        setResult(err.body as Record<string, unknown>);
        setResultIssues(body?.issues ?? null);
        setColumnPreview(null);
      } else {
        setSubmitError(err instanceof ApiError ? err.message : "Upload failed.");
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function confirmMapping() {
    await submitImport(mappingSelections);
  }

  async function viewIssues(batchId: string) {
    try {
      const issues = await api.get<ImportIssue[]>(`/imports/${batchId}/issues`);
      setOpenIssues({ batchId, issues });
    } catch {
      setOpenIssues({ batchId, issues: [] });
    }
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await api.delete(`/imports/${pendingDelete.id}`);
      setPendingDelete(null);
      loadBatches();
    } catch (err) {
      setDeleteError(err instanceof ApiError ? err.message : "Could not delete this upload.");
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>CET Uploads</h1>
          <p className="ui-label">Upload a daily CET spreadsheet to import, validate, and queue orders.</p>
        </div>
      </div>

      <div className="card">
        <form onSubmit={handleUpload} className="stack">
          <div className="row">
            <div className="field" style={{ flex: 1, minWidth: "16rem", marginBottom: 0 }}>
              <label htmlFor="cet-file">CET file (.xlsx, .xls, or .csv)</label>
              <input
                id="cet-file"
                type="file"
                accept=".xlsx,.xls,.csv"
                required
                onChange={(e) => {
                  const f = e.target.files?.[0] ?? null;
                  setFile(f);
                  setCategoryMismatchConfirmed(false);
                  // Auto-select File type from the filename — "funciona
                  // automáticamente" for the normal case where the file is
                  // named the usual way; left as-is (and flagged below via
                  // categoryMismatch) when the name gives no signal or the
                  // user later overrides it by hand.
                  const detected = f ? detectCategoryFromFilename(f.name) : null;
                  setDetectedCategory(detected);
                  if (detected) setCategory(detected);
                }}
              />
            </div>
            <div className="field" style={{ marginBottom: 0 }}>
              <label htmlFor="import-category">File type</label>
              <select
                id="import-category"
                value={category}
                onChange={(e) => {
                  setCategory(e.target.value as "SMART" | "LEGACY");
                  setCategoryMismatchConfirmed(false);
                }}
              >
                <option value="SMART">Smart file</option>
                <option value="LEGACY">Legacy Link - Smart file</option>
              </select>
            </div>
            <div className="field" style={{ marginBottom: 0 }}>
              <label htmlFor="import-mode">Import mode</label>
              <select
                id="import-mode"
                value={importMode}
                onChange={(e) => setImportMode(e.target.value as "OPERATIONAL" | "HISTORICAL_BACKFILL")}
                disabled={user?.role !== "ADMIN"}
              >
                <option value="OPERATIONAL">Operational (today's CET)</option>
                {user?.role === "ADMIN" && <option value="HISTORICAL_BACKFILL">Historical backfill (admin only)</option>}
              </select>
            </div>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!file || submitting || checkingColumns || (categoryMismatch && !categoryMismatchConfirmed)}
              title={categoryMismatch && !categoryMismatchConfirmed ? "Resolve the File type mismatch below first." : undefined}
              style={{ alignSelf: "flex-end" }}
            >
              {checkingColumns ? "Checking columns…" : submitting ? "Uploading…" : "Upload"}
            </button>
          </div>

          {categoryMismatch && detectedCategory && (
            <div className="banner banner-warning row" style={{ justifyContent: "space-between" }}>
              <span>
                This file's name suggests it's a <strong>{detectedCategory === "LEGACY" ? "Legacy" : "Smart"}</strong> file,
                but File type is set to <strong>{category === "LEGACY" ? "Legacy" : "Smart"}</strong>.
              </span>
              <div className="row" style={{ gap: "0.5rem" }}>
                <button
                  type="button"
                  className="btn"
                  disabled={submitting || checkingColumns}
                  onClick={() => {
                    setCategory(detectedCategory);
                    setCategoryMismatchConfirmed(false);
                  }}
                >
                  Use {detectedCategory === "LEGACY" ? "Legacy" : "Smart"}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={submitting || checkingColumns}
                  onClick={() => {
                    setCategoryMismatchConfirmed(true);
                    void runUpload(true);
                  }}
                >
                  Upload as {category === "LEGACY" ? "Legacy" : "Smart"} anyway
                </button>
              </div>
            </div>
          )}
          {duplicateNotice && (
            <div className="banner banner-warning row" style={{ justifyContent: "space-between" }}>
              <span>{duplicateNotice}</span>
              <button
                type="button"
                className="btn"
                disabled={submitting}
                onClick={() => {
                  setConfirmDuplicate(true);
                  // Pass true directly rather than relying on the setState
                  // above having landed yet — see the comment on
                  // submitImport for why that would silently no-op.
                  submitImport(undefined, true);
                }}
              >
                {submitting ? "Uploading…" : "Upload anyway"}
              </button>
            </div>
          )}
          {submitError && <div className="banner banner-error">{submitError}</div>}
        </form>

        {columnPreview && (
          <div className="card stack" style={{ marginTop: "1rem", background: "var(--color-bg)" }}>
            <h3>Match your columns</h3>
            <p className="ui-label">
              This file's columns don't match the usual CET headers. Tell us which of your columns is which — everything
              else is left as-is.
            </p>
            {columnPreview.missingRequired.map((field) => (
              <div key={field.key} className="row" style={{ justifyContent: "space-between" }}>
                <label style={{ fontWeight: 500 }}>{field.displayName}</label>
                <select
                  value={mappingSelections[field.key] ?? ""}
                  onChange={(e) => setMappingSelections((prev) => ({ ...prev, [field.key]: e.target.value }))}
                  style={{ minWidth: "16rem" }}
                >
                  <option value="">Select a column…</option>
                  {columnPreview.rawHeaders.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </div>
            ))}
            <div className="row">
              <button type="button" className="btn" onClick={() => setColumnPreview(null)} disabled={submitting}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={submitting || columnPreview.missingRequired.some((f) => !mappingSelections[f.key])}
                onClick={confirmMapping}
              >
                {submitting ? "Uploading…" : "Confirm mapping and import"}
              </button>
            </div>
          </div>
        )}

        {result && (
          <div className={`banner ${result.status === "REJECTED" ? "banner-error" : "banner-success"}`} style={{ marginTop: "1rem" }}>
            {result.status === "REJECTED" ? (
              <>File rejected — {String(result.errorRows)} row(s) had blocking errors. Zero orders were imported.</>
            ) : (
              <>
                Imported {String(result.importedRows)} of {String(result.totalRows)} row(s) — {String(result.immediateQueueRows)} queued
                immediately, {String(result.heldRows)} on hold, {String(result.duplicateRows)} duplicate(s) skipped.
              </>
            )}
          </div>
        )}
        {result &&
          Array.isArray(result.duplicates) &&
          (result.duplicates as DuplicateDetail[]).some((d) => d.reason === "NEEDS_REVIEW") && (
            <div className="banner banner-warning" style={{ marginTop: "0.5rem" }}>
              <div style={{ marginBottom: "0.4rem" }}>
                <strong>Needs review</strong> — already registered, but this file carries a{" "}
                <strong>different name or delivery address</strong>. Neither was changed. Find the highlighted row in
                Shipments (click "Review differences") to choose which to keep:
              </div>
              <ul style={{ margin: 0, paddingLeft: "1.1rem" }}>
                {(result.duplicates as DuplicateDetail[])
                  .filter((d) => d.reason === "NEEDS_REVIEW")
                  .map((d) => (
                    <li key={`conflict-${d.rowNumber}-${d.contractNumber}`}>
                      Order Number {d.contractNumber} ·{" "}
                      {(d.differs ?? []).includes("NAME") && (
                        <>
                          name — on file: <strong>{d.name ?? "(no name)"}</strong>, this file:{" "}
                          <strong>{d.incomingName ?? "(no name)"}</strong>
                        </>
                      )}
                      {(d.differs ?? []).length === 2 && " · "}
                      {(d.differs ?? []).includes("ADDRESS") && (
                        <>
                          address — on file: <strong>{d.existingAddress ?? "(none)"}</strong>, this file:{" "}
                          <strong>{d.incomingAddress ?? "(none)"}</strong>
                        </>
                      )}
                      <ExistingOrderCard order={d.existingOrder} />
                    </li>
                  ))}
              </ul>
            </div>
          )}
        {result &&
          Array.isArray(result.duplicates) &&
          (result.duplicates as DuplicateDetail[]).some((d) => d.reason !== "NEEDS_REVIEW") && (
            <div className="banner banner-warning" style={{ marginTop: "0.5rem" }}>
              <div style={{ marginBottom: "0.4rem" }}>
                Skipped as duplicate{(result.duplicates as DuplicateDetail[]).filter((d) => d.reason !== "NEEDS_REVIEW").length === 1 ? "" : "s"} — these were{" "}
                <strong>not</strong> imported:
              </div>
              <ul style={{ margin: 0, paddingLeft: "1.1rem" }}>
                {(result.duplicates as DuplicateDetail[])
                  .filter((d) => d.reason !== "NEEDS_REVIEW")
                  .map((d) => (
                    <li key={`${d.reason}-${d.rowNumber}-${d.contractNumber}`}>
                      <strong>{d.name ?? "(no name on record)"}</strong> — Order Number {d.contractNumber} ·{" "}
                      {d.reason === "ALREADY_REGISTERED"
                        ? d.detail === "ALREADY_FLAGGED"
                          ? "already registered — this file carries a different name or address that was already flagged for review earlier"
                          : "already registered — identical to the order on file, nothing to change"
                        : `repeated within this file (row ${d.rowNumber})`}
                      <ExistingOrderCard order={d.existingOrder} />
                    </li>
                  ))}
              </ul>
            </div>
          )}
        {result &&
          Array.isArray(result.pendingHoldRuleStates) &&
          (result.pendingHoldRuleStates as string[]).length > 0 && (
            <div className="banner banner-warning" style={{ marginTop: "0.5rem" }}>
              This file included order(s) for state(s) with no hold rule configured yet:{" "}
              <strong>{(result.pendingHoldRuleStates as string[]).join(", ")}</strong>. They were imported and are on
              hold — they can't ship until a hold period is set for {(result.pendingHoldRuleStates as string[]).length === 1 ? "it" : "each of them"}.{" "}
              {user?.role === "ADMIN" ? (
                <Link to="/admin/hold-rules">Set it on the Hold Rules page →</Link>
              ) : (
                "Ask an Admin to set it on the Hold Rules page."
              )}
            </div>
          )}
        {result &&
          Array.isArray(result.autoCreatedHoldRuleStates) &&
          (result.autoCreatedHoldRuleStates as string[]).length > 0 && (
            <div className="banner banner-warning" style={{ marginTop: "0.5rem" }}>
              This file included order(s) for state(s) with no hold rule configured yet:{" "}
              <strong>{(result.autoCreatedHoldRuleStates as string[]).join(", ")}</strong>. They were imported and are
              on hold with a default of{" "}
              <strong>
                {String(result.autoCreatedHoldRuleDays ?? 1)} day
                {Number(result.autoCreatedHoldRuleDays ?? 1) === 1 ? "" : "s"}
              </strong>{" "}
              assigned automatically — set the real hold period for{" "}
              {(result.autoCreatedHoldRuleStates as string[]).length === 1 ? "it" : "each of them"}.{" "}
              {user?.role === "ADMIN" ? (
                <Link to="/admin/hold-rules">Set it on the Hold Rules page →</Link>
              ) : (
                "Ask an Admin to set it on the Hold Rules page."
              )}
            </div>
          )}
        {resultIssues && resultIssues.length > 0 && <IssuesTable issues={resultIssues} />}
      </div>

      <div className="card">
        <h3 style={{ marginBottom: "1rem" }}>Recent imports</h3>
        {loadError && <div className="error-state">Couldn't load import history. <button className="btn" onClick={loadBatches}>Retry</button></div>}
        {!batches && !loadError && (
          <div className="stack">
            <div className="skeleton" style={{ height: "2rem" }} />
            <div className="skeleton" style={{ height: "2rem" }} />
          </div>
        )}
        {batches && batches.length === 0 && <div className="empty-state">No CET files uploaded yet.</div>}
        {batches && batches.length > 0 && (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>File</th>
                  <th>Mode</th>
                  <th>Status</th>
                  <th>Rows</th>
                  <th>Imported</th>
                  <th>Duplicates</th>
                  <th>Errors</th>
                  <th>Uploaded</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {batches.map((b) => (
                  <tr key={b.id}>
                    <td>{b.original_filename}</td>
                    <td>{b.import_mode}</td>
                    <td><StatusBadge status={b.status} /></td>
                    <td>{b.total_rows}</td>
                    <td>{b.imported_rows}</td>
                    <td>{b.duplicate_rows}</td>
                    <td>{b.error_rows}</td>
                    <td>{new Date(b.uploaded_at).toLocaleString()}</td>
                    <td className="row" style={{ gap: "0.5rem" }}>
                      <button type="button" className="btn" onClick={() => viewIssues(b.id)}>
                        Issues
                      </button>
                      {user?.role === "ADMIN" && (
                        <button
                          type="button"
                          className="btn btn-danger"
                          onClick={() => {
                            setDeleteError(null);
                            setPendingDelete(b);
                          }}
                        >
                          Delete
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {pendingDelete && (
        <div className="card stack" ref={deleteConfirmRef}>
          <h3>Delete "{pendingDelete.original_filename}"?</h3>
          <p className="ui-label">
            This permanently deletes this upload and every order it produced (import history, issues, and the original file).
            Blocked automatically if any of those orders already has a shipping label. This cannot be undone.
          </p>
          {deleteError && <div className="banner banner-error">{deleteError}</div>}
          <div className="row">
            <button type="button" className="btn" onClick={() => setPendingDelete(null)} disabled={deleting}>
              Cancel
            </button>
            <button type="button" className="btn btn-danger" onClick={confirmDelete} disabled={deleting}>
              {deleting ? "Deleting…" : "Delete permanently"}
            </button>
          </div>
        </div>
      )}

      {openIssues && (
        <div className="card">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h3>Issues</h3>
            <button type="button" className="btn" onClick={() => setOpenIssues(null)}>
              Close
            </button>
          </div>
          {openIssues.issues.length === 0 ? (
            <p className="ui-label">No issues recorded for this batch.</p>
          ) : (
            <IssuesTable issues={openIssues.issues} />
          )}
        </div>
      )}
    </div>
  );
}

function IssuesTable({ issues }: { issues: ImportIssue[] }) {
  return (
    <div className="table-scroll" style={{ marginTop: "1rem" }}>
      <table className="data-table">
        <thead>
          <tr>
            <th>Row</th>
            <th>Contract #</th>
            <th>Field</th>
            <th>Code</th>
            <th>Severity</th>
            <th>Message</th>
          </tr>
        </thead>
        <tbody>
          {issues.map((issue, i) => (
            <Fragment key={i}>
              <tr>
                <td>{issue.row_number}</td>
                <td>{issue.contract_number ?? "—"}</td>
                <td>{issue.field_name ?? "—"}</td>
                <td>{issue.issue_code}</td>
                <td>{issue.severity}</td>
                <td style={{ whiteSpace: "normal" }}>{issue.message}</td>
              </tr>
              {/* The order that was already in the system gets its own
                  full-width row — the Message column is far too narrow for it. */}
              {issue.existingOrder && (
                <tr>
                  <td colSpan={6} style={{ whiteSpace: "normal", paddingTop: 0 }}>
                    <ExistingOrderCard order={issue.existingOrder} />
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}
