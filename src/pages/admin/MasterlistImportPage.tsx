import { useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "../../lib/api";
import { parseMasterlistWorkbook, MasterlistFileError, type MasterlistParseResult } from "../../../worker/lib/masterlistImport";

// Kept small on purpose: this account is on Cloudflare's Free plan, which
// caps a single Worker request at 10ms of CPU time (confirmed via a real
// production 503 + `wrangler tail`). Parsing now happens entirely here in
// the browser (no such limit) — only small pre-parsed batches are sent to
// the server. A chunk's real cost varies with how many of its rows have a
// shipment (each one is an extra query to build/compile), so even at a
// fixed row count some chunks land close to the ceiling — confirmed live:
// a 100-row chunk size hit "Worker exceeded CPU time limit" twice during a
// real ~65k-row run, on different chunks each time (not deterministic).
// 25 gives real margin; combined with the auto-retry below, an occasional
// still-too-hot chunk (e.g. a cold isolate) self-heals without the user
// needing to click anything.
const CHUNK_SIZE = 25;
const CHUNK_RETRY_ATTEMPTS = 3;
const CHUNK_RETRY_DELAY_MS = 1500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
const MAX_FILE_BYTES = 25 * 1024 * 1024;
// Scope narrowed after the real full-file backfill (2026-08-26): only orders
// placed in this year are needed, not the file's full history. Filtered by
// Order Date (order.sale_date) — a null/unparseable date is excluded rather
// than guessed into either bucket. Hardcoded (not "current year") since this
// is a one-time backfill for a specific, already-decided scope, not a rule
// that should silently drift to a different year if ever run again later.
const TARGET_YEAR = "2026";

interface ImportProgress {
  processed: number;
  total: number;
  created: number;
  skippedExisting: number;
}

interface FinishResult {
  created: number;
  duplicateRows: number;
  totalRows: number;
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * One-time backfill from the user's real internal tracking workbook
 * ("Smart Shipment Masterlist.xlsx") — a separate tool from CET Uploads,
 * since the source shape is completely different (see
 * worker/lib/masterlistImport.ts and CLAUDE.md).
 *
 * Parsing happens right here in the browser (see CHUNK_SIZE's comment) —
 * "Preview" reads and maps the whole file locally, instantly, with no
 * server round trip at all. "Import" then streams the already-parsed rows
 * to the server in small chunks; each chunk checks its own contract
 * numbers against what already exists and skips duplicates, so a retry
 * after a dropped connection is always safe. Progress (and the running
 * created/skipped counts) update live as chunks land, and a failure keeps
 * whatever succeeded so far and resumes from there rather than restarting.
 */
export default function MasterlistImportPage() {
  const [file, setFile] = useState<File | null>(null);
  const [parsing, setParsing] = useState(false);
  const [parseResult, setParseResult] = useState<MasterlistParseResult | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [fullRowCount, setFullRowCount] = useState<number | null>(null);

  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [finished, setFinished] = useState<FinishResult | null>(null);

  const batchIdRef = useRef<string | null>(null);
  const nextIndexRef = useRef(0);
  const totalsRef = useRef({ created: 0, skippedExisting: 0 });

  async function handlePreview(e: FormEvent) {
    e.preventDefault();
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      setParseError("File exceeds the maximum allowed size.");
      return;
    }
    setParsing(true);
    setParseError(null);
    setParseResult(null);
    setFinished(null);
    setImportError(null);
    setProgress(null);
    batchIdRef.current = null;
    nextIndexRef.current = 0;
    totalsRef.current = { created: 0, skippedExisting: 0 };
    try {
      const buffer = await file.arrayBuffer();
      const fullResult = parseMasterlistWorkbook(buffer);
      const yearRows = fullResult.rows.filter((r) => r.order.sale_date?.startsWith(`${TARGET_YEAR}-`));
      const result: MasterlistParseResult = { ...fullResult, rows: yearRows };
      setFullRowCount(fullResult.rows.length);
      setParseResult(result);
    } catch (err) {
      setParseError(err instanceof MasterlistFileError || err instanceof Error ? err.message : "Could not read this file.");
    } finally {
      setParsing(false);
    }
  }

  async function runImport() {
    if (!parseResult || !file) return;
    setImporting(true);
    setImportError(null);
    try {
      if (!batchIdRef.current) {
        const buffer = await file.arrayBuffer();
        const fileHash = await sha256Hex(buffer);
        const { importBatchId } = await api.post<{ importBatchId: string }>("/masterlist-import/start", {
          filename: file.name,
          fileHash,
          totalRows: parseResult.rows.length,
        });
        batchIdRef.current = importBatchId;
      }

      const rows = parseResult.rows;
      while (nextIndexRef.current < rows.length) {
        const start = nextIndexRef.current;
        const slice = rows.slice(start, start + CHUNK_SIZE);

        let res: { created: number; skippedExisting: number } | null = null;
        let lastErr: unknown = null;
        for (let attempt = 1; attempt <= CHUNK_RETRY_ATTEMPTS; attempt++) {
          try {
            res = await api.post<{ created: number; skippedExisting: number }>(
              `/masterlist-import/${batchIdRef.current}/commit-chunk`,
              { rows: slice },
            );
            break;
          } catch (err) {
            lastErr = err;
            if (attempt < CHUNK_RETRY_ATTEMPTS) {
              setImportError(`Chunk hiccup (attempt ${attempt}/${CHUNK_RETRY_ATTEMPTS}) — retrying automatically…`);
              await sleep(CHUNK_RETRY_DELAY_MS);
            }
          }
        }
        if (!res) throw lastErr;
        setImportError(null);

        totalsRef.current = {
          created: totalsRef.current.created + res.created,
          skippedExisting: totalsRef.current.skippedExisting + res.skippedExisting,
        };
        nextIndexRef.current = start + slice.length;
        setProgress({
          processed: nextIndexRef.current,
          total: rows.length,
          created: totalsRef.current.created,
          skippedExisting: totalsRef.current.skippedExisting,
        });
      }

      const finishRes = await api.post<FinishResult>(`/masterlist-import/${batchIdRef.current}/finish`, {});
      setFinished(finishRes);
    } catch (err) {
      setImportError(
        err instanceof ApiError ? err.message : "This chunk failed — it's safe to click Import again, it resumes from where it left off.",
      );
    } finally {
      setImporting(false);
    }
  }

  const pct = progress && progress.total > 0 ? Math.round((progress.processed / progress.total) * 100) : 0;

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Masterlist Backfill</h1>
          <p className="ui-label">
            One-time import from the real "Smart Shipment Masterlist.xlsx" tracking workbook — adds orders missing from
            this app without duplicating anything already here. Only orders placed in {TARGET_YEAR} are included. The
            file is read in your browser; nothing large is uploaded to the server.
          </p>
        </div>
      </div>

      <div className="card stack">
        <form onSubmit={handlePreview} className="row">
          <div className="field" style={{ flex: 1, minWidth: "16rem", marginBottom: 0 }}>
            <label htmlFor="masterlist-file">Masterlist file (.xlsx)</label>
            <input id="masterlist-file" type="file" accept=".xlsx" required onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </div>
          <button type="submit" className="btn btn-primary" disabled={!file || parsing} style={{ alignSelf: "flex-end" }}>
            {parsing ? "Reading file…" : "Preview"}
          </button>
        </form>
        {parseError && <div className="banner banner-error">{parseError}</div>}
      </div>

      {parseResult && (
        <div className="card stack">
          <h3>Preview</h3>
          <div className="row">
            <span className="ui-label">For Shipping: {parseResult.sheetCounts.For_Shipping}</span>
            <span className="ui-label">Shipped: {parseResult.sheetCounts.Shipped}</span>
            <span className="ui-label">Removed/Cancelled: {parseResult.sheetCounts.RemovedCancelled}</span>
          </div>
          <div className="row">
            <span className="ui-label">Duplicated across sheets (skipped): {parseResult.droppedCrossSheetDuplicates}</span>
            <span className="ui-label">Already in this app: checked during import</span>
          </div>
          {fullRowCount !== null && (
            <p className="ui-label">
              Filtered to {TARGET_YEAR} orders only: {parseResult.rows.length} of {fullRowCount} total (all years,
              after cross-sheet duplicates removed).
            </p>
          )}
          <p style={{ fontWeight: 600 }}>{parseResult.rows.length} order(s) will be checked and imported if new.</p>

          {parseResult.warnings.length > 0 && (
            <div className="banner banner-warning" style={{ whiteSpace: "normal" }}>
              {parseResult.warnings.length} warning(s) — e.g.: {parseResult.warnings.slice(0, 5).join(" · ")}
            </div>
          )}

          {parseResult.rows.length > 0 && (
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
                  {parseResult.rows.slice(0, 10).map((r) => (
                    <tr key={r.contractNumber}>
                      <td>{r.sourceSheet}</td>
                      <td>{r.contractNumber}</td>
                      <td>{r.order.purchaser_name ?? "—"}</td>
                      <td>{r.order.shipping_recipient_name}</td>
                      <td>{r.order.category}</td>
                      <td>{r.order.order_status}</td>
                      <td>{r.shipment ? "Yes" : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {parseResult.rows.length === 0 ? (
            <p className="ui-label">Nothing to import from this file.</p>
          ) : finished ? (
            <div className="banner banner-success">
              Done — {finished.created} order(s) imported, {finished.duplicateRows} already existed and were skipped.
            </div>
          ) : (
            <div className="stack">
              {progress && (
                <div className="stack" style={{ gap: "0.35rem" }}>
                  <p className="ui-label">
                    Importing… {progress.processed} of {progress.total} ({pct}%) — {progress.created} created,{" "}
                    {progress.skippedExisting} already existed
                  </p>
                  <div style={{ background: "var(--color-border)", borderRadius: "999px", height: "0.5rem", overflow: "hidden" }}>
                    <div
                      style={{
                        width: `${pct}%`,
                        height: "100%",
                        background: "var(--color-accent)",
                        transition: "width 0.2s ease",
                      }}
                    />
                  </div>
                </div>
              )}
              {importError && <div className="banner banner-error">{importError}</div>}
              <button
                type="button"
                className="btn btn-primary"
                onClick={runImport}
                disabled={importing}
                style={{ alignSelf: "flex-start" }}
              >
                {importing ? "Importing…" : progress ? "Reintentar / continuar" : `Import ${parseResult.rows.length} order(s)`}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
