import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import StatusBadge from "../components/StatusBadge";
import StatusBreakdownChart from "../components/StatusBreakdownChart";
import StateBreakdownChart from "../components/StateBreakdownChart";
import { KpiCardTitle, SectionCardTitle } from "../components/CardTitle";
import { PackageIcon, TruckIcon, CalendarIcon, PieChartIcon, LocationPinIcon, AnomaliesIcon } from "../components/icons";

interface DashboardData {
  receivedNotShipped: { total: number; oldestAgeDays: number | null; byStatus: Record<string, number> };
  shippedYtd: { total: number; monthlyTrend: Record<string, number> };
  stateBreakdown: Record<string, { received: number; pending: number; shipped: number }>;
  topAnomalies: Array<{
    id: string;
    severity: string;
    title: string;
    explanation: string;
    affected_record_count: number;
    first_detected_at: string;
    last_detected_at: string;
    recommended_action: string;
  }>;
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

export default function HomePage() {
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState(false);

  function load() {
    setError(false);
    api
      .get<DashboardData>("/dashboard")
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
          <p className="ui-label">Operational overview.</p>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(16rem, 1fr))", gap: "1rem" }}>
        <div className="card">
          <KpiCardTitle icon={PackageIcon} tone="accent">Received, not yet shipped</KpiCardTitle>
          <div style={{ fontSize: "2rem", fontWeight: 700, marginTop: "0.5rem" }}>{data.receivedNotShipped.total}</div>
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
          <Link to="/shipments-dashboard?tab=for-shipping" className="micro-copy">
            View in Shipments →
          </Link>
        </div>

        <div className="card">
          <KpiCardTitle icon={TruckIcon} tone="warning">Awaiting tracking number</KpiCardTitle>
          <div style={{ fontSize: "2rem", fontWeight: 700, marginTop: "0.5rem" }}>{data.awaitingTrackingNumber}</div>
          <div className="micro-copy">Shipments marked as sent but still missing a tracking number.</div>
          <Link to="/shipments-dashboard?tab=shipped" className="micro-copy">
            View in Shipments →
          </Link>
        </div>

        <div className="card">
          <KpiCardTitle icon={CalendarIcon} tone="success">Shipped year-to-date</KpiCardTitle>
          <div style={{ fontSize: "2rem", fontWeight: 700, marginTop: "0.5rem" }}>{data.shippedYtd.total}</div>
          {monthEntries.length > 0 ? (
            <div className="micro-copy">
              {monthEntries.map(([month, count]) => `${month}: ${count}`).join(" · ")}
            </div>
          ) : (
            <div className="micro-copy">No shipments recorded yet.</div>
          )}
        </div>

        <div className="card">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <SectionCardTitle icon={AnomaliesIcon}>Top possible errors</SectionCardTitle>
            <Link to="/anomalies" className="micro-copy">
              View all →
            </Link>
          </div>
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

      {/* The two chart sections get their own wider row (each ~half width
          instead of ~quarter) so their numbers are easier to read — per
          explicit user request after the By-state chart got noticeably
          busier once historical-backfill states were included. */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(22rem, 1fr))", gap: "1rem" }}>
        <div className="card">
          <SectionCardTitle icon={PieChartIcon}>Shipment status breakdown</SectionCardTitle>
          <div style={{ marginTop: "0.5rem" }}>
            <StatusBreakdownChart byStatus={data.receivedNotShipped.byStatus} />
          </div>
        </div>

        <div className="card">
          <SectionCardTitle icon={LocationPinIcon}>By state</SectionCardTitle>
          <div style={{ marginTop: "0.5rem" }}>
            <StateBreakdownChart stateEntries={stateEntries} />
          </div>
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
