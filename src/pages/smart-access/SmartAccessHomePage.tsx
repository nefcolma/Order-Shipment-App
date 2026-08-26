import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../lib/api";
import StatusBadge from "../../components/StatusBadge";
import StatusBreakdownChart from "../../components/StatusBreakdownChart";

interface DashboardData {
  receivedNotShipped: { total: number; oldestAgeDays: number | null; byStatus: Record<string, number> };
  shippedYtd: { total: number; monthlyTrend: Record<string, number> };
  stateBreakdown: Record<string, { received: number; pending: number; shipped: number }>;
  topAnomalies: Array<{ id: string; severity: string; title: string; explanation: string }>;
  awaitingTrackingNumber: number;
  dataFreshness: {
    lastCetUpload: string | null;
    jobs: Array<{ job_name: string; last_run_at: string | null; last_success_at: string | null; last_status: string | null }>;
  };
}

function relativeTime(iso: string | null): string {
  if (!iso) return "never";
  const ms = Date.now() - new Date(iso).getTime();
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

const JOB_LABELS: Record<string, string> = {
  hold_release: "Midnight release",
  easypost_reconciliation: "EasyPost sync",
  anomaly_scan: "Anomaly engine",
};

// Read-only mirror of the staff Home page (same /dashboard data, via
// worker/routes/smartAccess.ts's shared buildDashboardPayload) — links
// that would normally jump into staff-only pages (Shipments Dashboard
// tabs, Anomalies) point at the Smart Access equivalents instead, and the
// Anomalies list has no drill-in link at all since that page isn't part
// of Smart Access's scope.
export default function SmartAccessHomePage() {
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState(false);

  function load() {
    setError(false);
    api
      .get<DashboardData>("/smart-access/data/dashboard")
      .then(setData)
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
  }, []);

  if (error) {
    return (
      <div className="error-state">
        Couldn't load the dashboard. <button className="btn" onClick={load}>Retry</button>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="stack">
        <div className="skeleton" style={{ height: "8rem" }} />
        <div className="skeleton" style={{ height: "8rem" }} />
      </div>
    );
  }

  const monthEntries = Object.entries(data.shippedYtd.monthlyTrend).sort(([a], [b]) => a.localeCompare(b));
  const stateEntries = Object.entries(data.stateBreakdown).sort(([, a], [, b]) => b.received - a.received);

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Dashboard</h1>
          <p className="ui-label">Operational overview (read-only).</p>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(16rem, 1fr))", gap: "1rem" }}>
        <div className="card">
          <div className="ui-label">Received, not yet shipped</div>
          <div style={{ fontSize: "2rem", fontWeight: 700 }}>{data.receivedNotShipped.total}</div>
          {data.receivedNotShipped.oldestAgeDays !== null && (
            <div className="micro-copy">Oldest: {data.receivedNotShipped.oldestAgeDays}d</div>
          )}
          <div className="row" style={{ marginTop: "0.5rem" }}>
            {Object.entries(data.receivedNotShipped.byStatus).map(([status, count]) => (
              <span key={status} className="micro-copy">
                <StatusBadge status={status} /> {count}
              </span>
            ))}
          </div>
          <Link to="/smart-access/shipments-dashboard?tab=for-shipping" className="micro-copy">
            View in Shipments →
          </Link>
        </div>

        <div className="card">
          <div className="ui-label">Awaiting tracking number</div>
          <div style={{ fontSize: "2rem", fontWeight: 700 }}>{data.awaitingTrackingNumber}</div>
          <div className="micro-copy">Shipments marked as sent but still missing a tracking number.</div>
          <Link to="/smart-access/shipments-dashboard?tab=shipped" className="micro-copy">
            View in Shipments →
          </Link>
        </div>

        <div className="card">
          <div className="ui-label">Shipped year-to-date</div>
          <div style={{ fontSize: "2rem", fontWeight: 700 }}>{data.shippedYtd.total}</div>
          {monthEntries.length > 0 ? (
            <div className="micro-copy">{monthEntries.map(([month, count]) => `${month}: ${count}`).join(" · ")}</div>
          ) : (
            <div className="micro-copy">No shipments recorded yet.</div>
          )}
        </div>

        <div className="card">
          <div className="ui-label">Shipment status breakdown</div>
          <div style={{ marginTop: "0.5rem" }}>
            <StatusBreakdownChart byStatus={data.receivedNotShipped.byStatus} />
          </div>
        </div>

        <div className="card">
          <div className="ui-label">By state</div>
          <div className="table-scroll" style={{ marginTop: "0.5rem", border: "none" }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>State</th>
                  <th>Received</th>
                  <th>Pending</th>
                  <th>Shipped</th>
                </tr>
              </thead>
              <tbody>
                {stateEntries.map(([state, counts]) => (
                  <tr key={state}>
                    <td>{state}</td>
                    <td>{counts.received}</td>
                    <td>{counts.pending}</td>
                    <td>{counts.shipped}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card">
          <div className="ui-label">Top possible errors</div>
          {data.topAnomalies.length === 0 ? (
            <div className="micro-copy" style={{ marginTop: "0.5rem" }}>
              Nothing flagged right now.
            </div>
          ) : (
            <div className="stack" style={{ marginTop: "0.5rem" }}>
              {data.topAnomalies.map((a) => (
                <div key={a.id} style={{ borderBottom: "1px solid var(--color-border)", paddingBottom: "0.5rem" }}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <strong style={{ fontSize: "0.875rem" }}>{a.title}</strong>
                    <span className={`badge ${a.severity === "HIGH" ? "badge-exception" : a.severity === "MEDIUM" ? "badge-hold" : "badge-neutral"}`}>
                      {a.severity}
                    </span>
                  </div>
                  <div className="micro-copy">{a.explanation}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="card">
        <div className="ui-label" style={{ marginBottom: "0.5rem" }}>
          Data freshness
        </div>
        <div className="row">
          <span className="micro-copy">Last CET upload: {relativeTime(data.dataFreshness.lastCetUpload)}</span>
          {data.dataFreshness.jobs.map((job) => (
            <span key={job.job_name} className="micro-copy">
              {JOB_LABELS[job.job_name] ?? job.job_name}: {relativeTime(job.last_success_at)}
              {job.last_status === "ERROR" && <span style={{ color: "var(--color-danger)" }}> (last run failed)</span>}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
