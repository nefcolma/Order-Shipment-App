import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, ApiError } from "../lib/api";
import StatusBadge from "../components/StatusBadge";
import OrderAgeRange, { type OrderAgeEndpoint } from "../components/OrderAgeRange";
import StatusBreakdownChart from "../components/StatusBreakdownChart";
import StateBreakdownChart from "../components/StateBreakdownChart";
import { KpiCardTitle, SectionCardTitle } from "../components/CardTitle";
import { PackageIcon, TruckIcon, CalendarIcon, PieChartIcon, LocationPinIcon, AnomaliesIcon } from "../components/icons";
import { formatDateMMDDYYYY } from "../lib/dateFormat";

interface DashboardData {
  receivedNotShipped: {
    total: number;
    oldestAgeDays: number | null;
    byStatus: Record<string, number>;
    // 2026-12-01; missing from a payload cached before then (falls back to "Oldest: Nd").
    oldestOrder?: OrderAgeEndpoint | null;
    newestOrder?: OrderAgeEndpoint | null;
  };
  shippedYtd: { total: number; monthlyTrend: Record<string, number> };
  // New alternate view for the same card (2026-09-09 request) — computed
  // server-side alongside YTD in the same query, not a separate fetch, so
  // the dropdown below switches instantly with no extra network round trip.
  shippedLast15Days: { total: number; sinceDateKey: string };
  // Optional: a payload cached before the 7-day option existed lacks it.
  shippedLast7Days?: { total: number; sinceDateKey: string };
  // 2026-09-15 request — best-effort (see the worker's own isNonUrnItem
  // doc comment: no structured "item type" field exists, so this is every
  // shipped order except one whose Remarks mentions a book or medallion).
  urnsShippedLast14Days: { total: number; sinceDateKey: string };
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
  easypost_label_search: "EasyPost label search",
  odoo_invoice_sync: "Odoo invoice sync",
  manual_easypost_sync: "Tracking-number search (manual)",
  manual_easypost_status_update: "Status update (manual)",
  anomaly_scan: "Anomaly engine",
};

type ShippedRange = "ytd" | "last7" | "last15";

interface UrnsRangeResult {
  startDateKey: string;
  endDateKey: string;
  total: number;
  urnsTotal: number;
}

export default function HomePage() {
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState(false);
  // Defaults to year-to-date, growing as shipments are added — the dropdown
  // is the only way to switch to the last-15-days alternate view, per
  // explicit request. Local UI state only; both totals already arrive in
  // the same payload, so switching this never triggers a new fetch.
  const [shippedRange, setShippedRange] = useState<ShippedRange>("ytd");

  // Custom date range for "Urns shipped" (2026-09-30 request) — unlike the
  // shipped-range dropdown above, a custom range is arbitrary and can't be
  // precomputed into the cached dashboard payload, so it's its own on-demand
  // fetch (GET /dashboard/urns-shipped) only made when the user actually
  // applies a range. "Last 14 days" stays the default view and needs no
  // extra request.
  const [urnsMode, setUrnsMode] = useState<"last14" | "custom">("last14");
  const [urnsStart, setUrnsStart] = useState("");
  const [urnsEnd, setUrnsEnd] = useState("");
  const [urnsCustomResult, setUrnsCustomResult] = useState<UrnsRangeResult | null>(null);
  const [urnsCustomLoading, setUrnsCustomLoading] = useState(false);
  const [urnsCustomError, setUrnsCustomError] = useState<string | null>(null);

  async function applyUrnsCustomRange() {
    if (!urnsStart || !urnsEnd) return;
    setUrnsCustomLoading(true);
    setUrnsCustomError(null);
    try {
      const result = await api.get<UrnsRangeResult>(
        `/dashboard/urns-shipped?start=${urnsStart}&end=${urnsEnd}`,
      );
      setUrnsCustomResult(result);
    } catch (err) {
      setUrnsCustomError(err instanceof ApiError ? err.message : "Could not load that range.");
      setUrnsCustomResult(null);
    } finally {
      setUrnsCustomLoading(false);
    }
  }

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
          {data.receivedNotShipped.oldestOrder !== undefined ? (
            <OrderAgeRange
              oldest={data.receivedNotShipped.oldestOrder}
              newest={data.receivedNotShipped.newestOrder}
              basePath="/shipments-dashboard"
            />
          ) : (
            data.receivedNotShipped.oldestAgeDays !== null && (
              <div className="micro-copy">Oldest: {data.receivedNotShipped.oldestAgeDays}d</div>
            )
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
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <KpiCardTitle icon={CalendarIcon} tone="success">
              {shippedRange === "ytd" ? "Shipped year-to-date" : shippedRange === "last7" ? "Shipped, last 7 days" : "Shipped, last 15 days"}
            </KpiCardTitle>
            <select
              value={shippedRange}
              onChange={(e) => setShippedRange(e.target.value as ShippedRange)}
              style={{ padding: "0.2rem 0.4rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", fontSize: "0.75rem" }}
              aria-label="Shipped summary range"
            >
              <option value="ytd">Year to date</option>
              {data.shippedLast7Days && <option value="last7">Last 7 days</option>}
              <option value="last15">Last 15 days</option>
            </select>
          </div>
          <div style={{ fontSize: "2rem", fontWeight: 700, marginTop: "0.5rem" }}>
            {shippedRange === "ytd" ? data.shippedYtd.total : (shippedRange === "last7" ? data.shippedLast7Days : data.shippedLast15Days)?.total ?? 0}
          </div>
          {shippedRange === "ytd" ? (
            monthEntries.length > 0 ? (
              <div className="micro-copy">
                {monthEntries.map(([month, count]) => `${month}: ${count}`).join(" · ")}
              </div>
            ) : (
              <div className="micro-copy">No shipments recorded yet.</div>
            )
          ) : (
            <div className="micro-copy">
              Since {formatDateMMDDYYYY((shippedRange === "last7" ? data.shippedLast7Days : data.shippedLast15Days)?.sinceDateKey ?? data.shippedLast15Days.sinceDateKey)} (today included)
            </div>
          )}
        </div>

        <div className="card">
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <KpiCardTitle icon={PackageIcon} tone="accent">
              {urnsMode === "last14" ? "Urns shipped, last 14 days" : "Urns shipped"}
            </KpiCardTitle>
            <button
              type="button"
              className="btn"
              style={{ padding: "0.2rem 0.5rem", fontSize: "0.75rem" }}
              onClick={() => {
                setUrnsMode((m) => (m === "last14" ? "custom" : "last14"));
                setUrnsCustomError(null);
              }}
            >
              {urnsMode === "last14" ? "Custom range" : "Last 14 days"}
            </button>
          </div>

          {urnsMode === "last14" ? (
            <>
              <div style={{ fontSize: "2rem", fontWeight: 700, marginTop: "0.5rem" }}>{data.urnsShippedLast14Days.total}</div>
              <div className="micro-copy">Since {formatDateMMDDYYYY(data.urnsShippedLast14Days.sinceDateKey)} — excludes orders whose Remarks mention a book or medallion.</div>
            </>
          ) : (
            <>
              <div className="row" style={{ marginTop: "0.5rem", gap: "0.4rem", alignItems: "center", flexWrap: "wrap" }}>
                <input
                  type="date"
                  value={urnsStart}
                  onChange={(e) => setUrnsStart(e.target.value)}
                  aria-label="Start date"
                  style={{ padding: "0.25rem 0.4rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", fontSize: "0.8125rem" }}
                />
                <span className="micro-copy">to</span>
                <input
                  type="date"
                  value={urnsEnd}
                  onChange={(e) => setUrnsEnd(e.target.value)}
                  aria-label="End date"
                  style={{ padding: "0.25rem 0.4rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", fontSize: "0.8125rem" }}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ padding: "0.25rem 0.6rem", fontSize: "0.8125rem" }}
                  disabled={!urnsStart || !urnsEnd || urnsCustomLoading}
                  onClick={applyUrnsCustomRange}
                >
                  {urnsCustomLoading ? "Loading…" : "Apply"}
                </button>
              </div>
              {urnsCustomError && (
                <div className="micro-copy" style={{ color: "var(--color-danger)", marginTop: "0.35rem" }}>
                  {urnsCustomError}
                </div>
              )}
              {urnsCustomResult && !urnsCustomError && (
                <>
                  <div style={{ fontSize: "2rem", fontWeight: 700, marginTop: "0.5rem" }}>{urnsCustomResult.urnsTotal}</div>
                  <div className="micro-copy">
                    {formatDateMMDDYYYY(urnsCustomResult.startDateKey)} – {formatDateMMDDYYYY(urnsCustomResult.endDateKey)} — excludes orders whose
                    Remarks mention a book or medallion.
                  </div>
                </>
              )}
            </>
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
