import { useState, type FormEvent } from "react";
import { api, ApiError } from "../../lib/api";

interface PreviewSampleRow {
  sourceSheet: string;
  contractNumber: string;
  billToName: string | null;
  shipToName: string;
  category: string;
  orderStatus: string;
  hasTrackingNumber: boolean;
}

interface PreviewResult {
  importBatchId: string;
  sheetCounts: { For_Shipping: number; Shipped: number; RemovedCancelled: number };
  droppedCrossSheetDuplicates: number;
  existingDuplicateCount: number;
  newRowCount: number;
  warnings: string[];
  sample: PreviewSampleRow[];
}

/**
 * One-time backfill from the user's real internal tracking workbook
 * ("Smart Shipment Masterlist.xlsx") — a separate tool from CET Uploads,
 * since the source shape is completely different (see
 * worker/lib/masterlistImport.ts and CLAUDE.md). Preview always runs
 * first and never writes anything; committing happens in chunks with a
 * visible progress count, since a real file backs ~66,000 rows and can't
 * be committed in a single request.
 */
export default function MasterlistImportPage() {
  const [file, setFile] = useState<File | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [committing, setCommitting] = useState(false);
  const [progress, setProgress] = useState<{ committed: number; total: number } | null>(null);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function handlePreview(e: FormEvent) {
    e.preventDefault();
    if (!file) return;
    setPreviewing(true);
    setPreviewError(null);
    setPreview(null);
    setDone(false);
    setProgress(null);
    setCommitError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await api.postForm<PreviewResult>("/masterlist-import/preview", form);
      setPreview(res);
    } catch (err) {
      setPreviewError(err instanceof ApiError ? err.message : "Could not read this file.");
    } finally {
      setPreviewing(false);
    }
  }

  async function handleCommit() {
    if (!preview) return;
    setCommitting(true);
    setCommitError(null);
    try {
      let isDone = false;
      while (!isDone) {
        const res = await api.post<{ committed: number; total: number; done: boolean }>(
          `/masterlist-import/${preview.importBatchId}/commit-chunk`,
          {},
        );
        setProgress({ committed: res.committed, total: res.total });
        isDone = res.done;
      }
      setDone(true);
    } catch (err) {
      setCommitError(
        err instanceof ApiError ? err.message : "This chunk failed — it's safe to click Import again, it resumes from where it left off.",
      );
    } finally {
      setCommitting(false);
    }
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Masterlist Backfill</h1>
          <p className="ui-label">
            One-time import from the real "Smart Shipment Masterlist.xlsx" tracking workbook — adds orders missing from
            this app without duplicating anything already here.
          </p>
        </div>
      </div>

      <div className="card stack">
        <form onSubmit={handlePreview} className="row">
          <div className="field" style={{ flex: 1, minWidth: "16rem", marginBottom: 0 }}>
            <label htmlFor="masterlist-file">Masterlist file (.xlsx)</label>
            <input id="masterlist-file" type="file" accept=".xlsx" required onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </div>
          <button type="submit" className="btn btn-primary" disabled={!file || previewing} style={{ alignSelf: "flex-end" }}>
            {previewing ? "Reading file…" : "Preview"}
          </button>
        </form>
        {previewError && <div className="banner banner-error">{previewError}</div>}
      </div>

      {preview && (
        <div className="card stack">
          <h3>Preview</h3>
          <div className="row">
            <span className="ui-label">For Shipping: {preview.sheetCounts.For_Shipping}</span>
            <span className="ui-label">Shipped: {preview.sheetCounts.Shipped}</span>
            <span className="ui-label">Removed/Cancelled: {preview.sheetCounts.RemovedCancelled}</span>
          </div>
          <div className="row">
            <span className="ui-label">Already in this app (skipped): {preview.existingDuplicateCount}</span>
            <span className="ui-label">Duplicated across sheets (skipped): {preview.droppedCrossSheetDuplicates}</span>
          </div>
          <p style={{ fontWeight: 600 }}>{preview.newRowCount} new order(s) will be created.</p>

          {preview.warnings.length > 0 && (
            <div className="banner banner-warning" style={{ whiteSpace: "normal" }}>
              {preview.warnings.length} warning(s) — e.g.: {preview.warnings.slice(0, 5).join(" · ")}
            </div>
          )}

          {preview.sample.length > 0 && (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Sheet</th>
                    <th>Order Number</th>
                    <th>Bill To</th>
                    <th>Ship To</th>
                    <th>Group</th>
                    <th>Status</th>
                    <th>Tracking?</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.sample.map((r) => (
                    <tr key={r.contractNumber}>
                      <td>{r.sourceSheet}</td>
                      <td>{r.contractNumber}</td>
                      <td>{r.billToName ?? "—"}</td>
                      <td>{r.shipToName}</td>
                      <td>{r.category}</td>
                      <td>{r.orderStatus}</td>
                      <td>{r.hasTrackingNumber ? "Yes" : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {preview.newRowCount === 0 ? (
            <p className="ui-label">Nothing new to import from this file.</p>
          ) : done ? (
            <div className="banner banner-success">Done — {progress?.committed ?? preview.newRowCount} order(s) imported.</div>
          ) : (
            <div className="stack">
              {progress && (
                <p className="ui-label">
                  Importing… {progress.committed} of {progress.total}
                </p>
              )}
              {commitError && <div className="banner banner-error">{commitError}</div>}
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleCommit}
                disabled={committing}
                style={{ alignSelf: "flex-start" }}
              >
                {committing ? "Importing…" : `Import ${preview.newRowCount} order(s)`}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
