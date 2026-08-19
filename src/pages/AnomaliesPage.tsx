import { useEffect, useState } from "react";
import { api, ApiError } from "../lib/api";

interface Anomaly {
  id: string;
  finding_type: string;
  severity: string;
  title: string;
  explanation: string;
  recommended_action: string;
  affected_record_count: number;
  first_detected_at: string;
  last_detected_at: string;
  status: string;
}

export default function AnomaliesPage() {
  const [status, setStatus] = useState<"OPEN" | "RESOLVED" | "DISMISSED">("OPEN");
  const [anomalies, setAnomalies] = useState<Anomaly[] | null>(null);
  const [error, setError] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  function load() {
    setError(false);
    api
      .get<Anomaly[]>(`/anomalies?status=${status}`)
      .then(setAnomalies)
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  async function act(id: string, action: "resolve" | "dismiss") {
    setBusyId(id);
    setActionError(null);
    try {
      await api.post(`/anomalies/${id}/${action}`, {});
      load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not update finding.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Anomalies</h1>
          <p className="ui-label">Operational findings detected automatically. Nothing here is invented — every finding has concrete evidence.</p>
        </div>
        <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
          <option value="OPEN">Open</option>
          <option value="RESOLVED">Resolved</option>
          <option value="DISMISSED">Dismissed</option>
        </select>
      </div>

      {actionError && <div className="banner banner-error">{actionError}</div>}

      <div className="card">
        {error && (
          <div className="error-state">
            Couldn't load anomalies. <button className="btn" onClick={load}>Retry</button>
          </div>
        )}
        {!anomalies && !error && <div className="skeleton" style={{ height: "8rem" }} />}
        {anomalies && anomalies.length === 0 && <div className="empty-state">Nothing here.</div>}
        {anomalies && anomalies.length > 0 && (
          <div className="stack">
            {anomalies.map((a) => (
              <div key={a.id} style={{ borderBottom: "1px solid var(--color-border)", paddingBottom: "1rem" }}>
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <strong>{a.title}</strong>
                  <span
                    className={`badge ${a.severity === "HIGH" ? "badge-exception" : a.severity === "MEDIUM" ? "badge-hold" : "badge-neutral"}`}
                  >
                    {a.severity}
                  </span>
                </div>
                <p style={{ margin: "0.25rem 0" }}>{a.explanation}</p>
                <p className="micro-copy">
                  {a.affected_record_count} affected · first seen {new Date(a.first_detected_at).toLocaleString()} · last seen{" "}
                  {new Date(a.last_detected_at).toLocaleString()}
                </p>
                {a.recommended_action && <p className="micro-copy">Recommended: {a.recommended_action}</p>}
                {status === "OPEN" && (
                  <div className="row" style={{ marginTop: "0.5rem" }}>
                    <button type="button" className="btn btn-primary" disabled={busyId === a.id} onClick={() => act(a.id, "resolve")}>
                      Resolve
                    </button>
                    <button type="button" className="btn" disabled={busyId === a.id} onClick={() => act(a.id, "dismiss")}>
                      Dismiss
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
