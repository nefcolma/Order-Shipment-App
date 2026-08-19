import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { api, ApiError } from "../lib/api";
import StatusBadge from "../components/StatusBadge";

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

export default function ShippingBatchesPage() {
  const { user } = useAuth();
  const [params] = useSearchParams();
  const [batches, setBatches] = useState<Batch[] | null>(null);
  const [error, setError] = useState(false);
  const [detail, setDetail] = useState<BatchDetail | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [voiding, setVoiding] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  function loadBatches() {
    setError(false);
    api
      .get<Batch[]>("/shipping-batches")
      .then((data) => {
        setBatches(data);
        const highlight = params.get("highlight");
        if (highlight) openDetail(highlight);
      })
      .catch(() => setError(true));
  }

  useEffect(() => {
    loadBatches();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function openDetail(batchId: string) {
    setActionError(null);
    try {
      const d = await api.get<BatchDetail>(`/shipping-batches/${batchId}`);
      setDetail(d);
    } catch {
      setActionError("Could not load batch detail.");
    }
  }

  function downloadReport(batchId: string, reportId: string, templateKey: string) {
    const a = document.createElement("a");
    a.href = `/api/v1/shipping-batches/${batchId}/reports/${reportId}/download`;
    a.download = `${templateKey}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function downloadAll(d: BatchDetail) {
    for (const r of d.reports) downloadReport(d.id, r.id, r.template_key);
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
          <h1>Shipping Batches</h1>
          <p className="ui-label">History of generated batches and their reports.</p>
        </div>
      </div>

      <div className="card">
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
        {batches && batches.length === 0 && <div className="empty-state">No shipping batches generated yet.</div>}
        {batches && batches.length > 0 && (
          <div className="table-scroll">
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
                {batches.map((b) => (
                  <tr key={b.id}>
                    <td>{b.batch_number}</td>
                    <td>{b.business_date}</td>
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
          </div>
        )}
      </div>

      {detail && (
        <div className="card stack">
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
              Download all 4 reports
            </button>
            {detail.reports.map((r) => (
              <button key={r.id} type="button" className="btn" onClick={() => downloadReport(detail.id, r.id, r.template_key)}>
                {r.template_key.replace("REPORT_", "Report ")} ({r.row_count} rows)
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
