import { useEffect, useState, type FormEvent } from "react";
import { useAuth } from "../context/AuthContext";
import { api, ApiError } from "../lib/api";
import StatusBadge from "../components/StatusBadge";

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
}

interface ColumnPreview {
  rawHeaders: string[];
  autoMatched: Record<string, string>;
  missingRequired: { key: string; displayName: string }[];
}

export default function ImportsPage() {
  const { user } = useAuth();
  const [batches, setBatches] = useState<ImportBatch[] | null>(null);
  const [loadError, setLoadError] = useState(false);

  const [file, setFile] = useState<File | null>(null);
  const [importMode, setImportMode] = useState<"OPERATIONAL" | "HISTORICAL_BACKFILL">("OPERATIONAL");
  const [category, setCategory] = useState<"SMART" | "LEGACY">("SMART");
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

  async function handleUpload(e: FormEvent) {
    e.preventDefault();
    if (!file) return;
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

  async function submitImport(columnMapping?: Record<string, string>) {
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
    if (confirmDuplicate) form.append("confirm_duplicate_file", "true");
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
              <label htmlFor="cet-file">CET file (.xlsx or .csv)</label>
              <input
                id="cet-file"
                type="file"
                accept=".xlsx,.csv"
                required
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              />
            </div>
            <div className="field" style={{ marginBottom: 0 }}>
              <label htmlFor="import-category">File type</label>
              <select id="import-category" value={category} onChange={(e) => setCategory(e.target.value as "SMART" | "LEGACY")}>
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
            <button type="submit" className="btn btn-primary" disabled={!file || submitting || checkingColumns} style={{ alignSelf: "flex-end" }}>
              {checkingColumns ? "Checking columns…" : submitting ? "Uploading…" : "Upload"}
            </button>
          </div>

          {duplicateNotice && (
            <div className="banner banner-warning row" style={{ justifyContent: "space-between" }}>
              <span>{duplicateNotice}</span>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setConfirmDuplicate(true);
                  setDuplicateNotice(null);
                }}
              >
                Upload anyway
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
        <div className="card stack">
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
            <tr key={i}>
              <td>{issue.row_number}</td>
              <td>{issue.contract_number ?? "—"}</td>
              <td>{issue.field_name ?? "—"}</td>
              <td>{issue.issue_code}</td>
              <td>{issue.severity}</td>
              <td style={{ whiteSpace: "normal" }}>{issue.message}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
