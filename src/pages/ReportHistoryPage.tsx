import { useEffect, useRef, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { api, ApiError } from "../lib/api";
import StatusBadge from "../components/StatusBadge";
import { formatDateMMDDYYYY } from "../lib/dateFormat";

// The list shows this many batches and expands to the whole list on request (2026-10-23).
const COMPACT_ROWS = 10;

interface Batch {
  id: string;
  batch_number: string;
  business_date: string;
  status: string;
  order_count: number;
  generated_at: string;
  void_reason: string | null;
}

interface ReportFile {
  id: string;
  template_key: string;
  row_count: number;
}

interface BatchDetail extends Batch {
  reports: ReportFile[];
}

// Standalone page for browsing/downloading previously generated shipping
// batches and their report files — split out of Shipments Dashboard (was
// its "Batches" tab) per explicit user request, and renamed to describe
// what it actually does (view and re-download past reports), not just
// list raw batch records.
export default function ReportHistoryPage() {
  const { user } = useAuth();
  const [batches, setBatches] = useState<Batch[] | null>(null);
  const [error, setError] = useState(false);
  const [detail, setDetail] = useState<BatchDetail | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [voiding, setVoiding] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // Date filter on the batch's Business Date (both ends inclusive, either can stay empty),
  // applied by the server before its row cap so it can reach older batches too.
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [showAll, setShowAll] = useState(false);
  const detailRef = useRef<HTMLDivElement | null>(null);

  function loadBatches() {
    setError(false);
    const query = new URLSearchParams();
    if (fromDate) query.set("from", fromDate);
    if (toDate) query.set("to", toDate);
    api
      .get<Batch[]>(`/shipping-batches${query.size > 0 ? `?${query}` : ""}`)
      .then(setBatches)
      .catch(() => setError(true));
  }

  useEffect(() => {
    loadBatches();
    setShowAll(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromDate, toDate]);

  // With the whole list expanded, "View" opens the detail far below the row — bring it into view.
  useEffect(() => {
    if (detail) detailRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [detail?.id]);

  async function openDetail(batchId: string) {
    setActionError(null);
    try {
      const d = await api.get<BatchDetail>(`/shipping-batches/${batchId}`);
      setDetail(d);
    } catch {
      setActionError("Could not load batch detail.");
    }
  }

  function downloadReport(batchId: string, reportId: string, templateKey: string, businessDate: string) {
    const a = document.createElement("a");
    a.href = `/api/v1/shipping-batches/${batchId}/reports/${reportId}/download`;
    a.download = `${templateKey}_${businessDate}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // 2026-09-23: reverted from a staggered individual-file loop back to a
  // real ZIP — that loop hit Chrome's actual "automatic multiple downloads"
  // block (confirmed live: the server served every file, the browser only
  // let the first one through, no code-side workaround exists for that).
  // A single ZIP is one real download, so it can never be blocked. The
  // individual per-file buttons below are untouched — each is its own real
  // click, already immune to this for the same reason.
  function downloadAll(d: BatchDetail) {
    const a = document.createElement("a");
    a.href = `/api/v1/shipping-batches/${d.id}/reports/download-all`;
    a.download = `${d.batch_number}.zip`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function handleVoid(batchId: string) {
    if (!voidReason.trim()) return;
    setVoiding(true);
    setActionError(null);
    try {
      await api.post(`/shipping-batches/${batchId}/void`, { reason: voidReason.trim() });
      setVoidReason("");
      await openDetail(batchId);
      loadBatches();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not void the batch.");
    } finally {
      setVoiding(false);
    }
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Report History</h1>
          <p className="ui-label">Every generated shipping batch, and the report files it produced.</p>
        </div>
      </div>

      {error && (
        <div className="error-state">
          Couldn't load batches. <button className="btn" onClick={loadBatches}>Retry</button>
        </div>
      )}
      {!batches && !error && (
        <div className="stack">
          <div className="skeleton" style={{ height: "2rem" }} />
          <div className="skeleton" style={{ height: "2rem" }} />
        </div>
      )}
      <div className="row" style={{ gap: "1rem", alignItems: "flex-end" }}>
        <div className="field" style={{ marginBottom: 0 }}>
          <label>From (Business Date)</label>
          <input type="date" value={fromDate} max={toDate || undefined} onChange={(e) => setFromDate(e.target.value)} />
        </div>
        <div className="field" style={{ marginBottom: 0 }}>
          <label>To</label>
          <input type="date" value={toDate} min={fromDate || undefined} onChange={(e) => setToDate(e.target.value)} />
        </div>
        {(fromDate || toDate) && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              setFromDate("");
              setToDate("");
            }}
          >
            Clear dates
          </button>
        )}
      </div>

      {batches && batches.length === 0 && (
        <div className="empty-state">{fromDate || toDate ? "No batches in that date range." : "No shipping batches generated yet."}</div>
      )}
      {batches && batches.length > 0 && (
        <>
          <table className="data-table">
            <thead>
              <tr>
                <th>Batch #</th>
                <th>Business Date</th>
                <th>Status</th>
                <th>Orders</th>
                <th>Generated</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {(showAll ? batches : batches.slice(0, COMPACT_ROWS)).map((b) => (
                <tr key={b.id}>
                  <td>{b.batch_number}</td>
                  <td>{formatDateMMDDYYYY(b.business_date)}</td>
                  <td><StatusBadge status={b.status} /></td>
                  <td>{b.order_count}</td>
                  <td>{new Date(b.generated_at).toLocaleString()}</td>
                  <td>
                    <button type="button" className="btn" onClick={() => openDetail(b.id)}>
                      View
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span className="ui-label">
              Showing {showAll ? batches.length : Math.min(COMPACT_ROWS, batches.length)} of {batches.length} batch{batches.length === 1 ? "" : "es"}
              {fromDate || toDate ? " in that date range" : ""}
            </span>
            {batches.length > COMPACT_ROWS && (
              <button type="button" className="btn" onClick={() => setShowAll((v) => !v)}>
                {showAll ? `Show only the first ${COMPACT_ROWS}` : `Show all ${batches.length}`}
              </button>
            )}
          </div>
        </>
      )}

      {detail && (
        <div className="card stack" ref={detailRef}>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h3>
              {detail.batch_number} <StatusBadge status={detail.status} />
            </h3>
            <button type="button" className="btn" onClick={() => setDetail(null)}>
              Close
            </button>
          </div>

          {actionError && <div className="banner banner-error">{actionError}</div>}
          {detail.status === "VOIDED" && detail.void_reason && (
            <div className="banner banner-warning">Voided: {detail.void_reason}</div>
          )}

          <div className="row">
            <button type="button" className="btn btn-primary" onClick={() => downloadAll(detail)}>
              Download all reports
            </button>
            {detail.reports.map((r) => (
              <button key={r.id} type="button" className="btn" onClick={() => downloadReport(detail.id, r.id, r.template_key, detail.business_date)}>
                {r.template_key} ({r.row_count} rows)
              </button>
            ))}
          </div>

          {user?.role === "ADMIN" && detail.status === "COMPLETE" && (
            <div className="row">
              <input
                placeholder="Reason for voiding this batch"
                value={voidReason}
                onChange={(e) => setVoidReason(e.target.value)}
                style={{ flex: 1, minWidth: "16rem", padding: "0.5rem 0.75rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
              />
              <button type="button" className="btn btn-danger" disabled={!voidReason.trim() || voiding} onClick={() => handleVoid(detail.id)}>
                {voiding ? "Voiding…" : "Void batch"}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
