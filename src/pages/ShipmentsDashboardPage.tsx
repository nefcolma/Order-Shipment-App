import { useEffect, useState } from "react";
import { api, ApiError } from "../lib/api";
import StatusBadge from "../components/StatusBadge";

type TabKey = "FOR_SHIPPING" | "SHIPPED" | "TRACKING" | "REMOVED_CANCELLED" | "SMART_CHARGES";

const TABS: { key: TabKey; label: string }[] = [
  { key: "FOR_SHIPPING", label: "For Shipping" },
  { key: "SHIPPED", label: "Shipped" },
  { key: "TRACKING", label: "Tracking" },
  { key: "REMOVED_CANCELLED", label: "Removed/Cancelled" },
  { key: "SMART_CHARGES", label: "Smart Charges" },
];

interface ForShippingRow {
  id: string;
  contract_number: string;
  shipping_recipient_name: string;
  state: string;
  city: string | null;
  sale_entry_date: string;
  eligible_ship_at: string;
  order_status: string;
}

interface ShippedRow {
  orderId: string;
  contract_number: string;
  billToName: string;
  sale_date: string | null;
  label_created_at: string | null;
  carrier: string | null;
  tracking_number: string | null;
  normalized_status: string;
}

interface TrackingRow {
  contract_number: string;
  shipping_recipient_name: string;
  carrier: string | null;
  tracking_number: string | null;
  normalized_status: string;
  provider_status: string | null;
  last_synced_at: string | null;
}

interface RemovedCancelledRow {
  id: string;
  contract_number: string;
  shipping_recipient_name: string;
  state: string;
  order_status: string;
  updated_at: string;
}

interface ReportFile {
  id: string;
  template_key: string;
}

export default function ShipmentsDashboardPage() {
  const [activeTab, setActiveTab] = useState<TabKey>("FOR_SHIPPING");
  const [forShipping, setForShipping] = useState<ForShippingRow[] | null>(null);
  const [shipped, setShipped] = useState<ShippedRow[] | null>(null);
  const [tracking, setTracking] = useState<TrackingRow[] | null>(null);
  const [removedCancelled, setRemovedCancelled] = useState<RemovedCancelledRow[] | null>(null);
  const [error, setError] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [generateNotice, setGenerateNotice] = useState<string | null>(null);

  function load() {
    setError(false);
    Promise.all([
      api.get<ForShippingRow[]>("/shipments-dashboard/for-shipping"),
      api.get<ShippedRow[]>("/shipments-dashboard/shipped"),
      api.get<TrackingRow[]>("/shipments-dashboard/tracking"),
      api.get<RemovedCancelledRow[]>("/shipments-dashboard/removed-cancelled"),
    ])
      .then(([fs, sh, tr, rc]) => {
        setForShipping(fs);
        setShipped(sh);
        setTracking(tr);
        setRemovedCancelled(rc);
      })
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
  }, []);

  function downloadReport(batchId: string, reportId: string, templateKey: string) {
    const a = document.createElement("a");
    a.href = `/api/v1/shipping-batches/${batchId}/reports/${reportId}/download`;
    a.download = `${templateKey}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function handleGenerateAndDownload() {
    setGenerating(true);
    setGenerateError(null);
    setGenerateNotice(null);
    try {
      const batch = await api.post<{ id: string }>("/shipping-batches", {});
      const detail = await api.get<{ reports: ReportFile[] }>(`/shipping-batches/${batch.id}`);
      if (detail.reports.length === 0) {
        setGenerateNotice("No report files were generated — there may be nothing eligible to ship right now.");
      } else {
        for (const r of detail.reports) downloadReport(batch.id, r.id, r.template_key);
        setGenerateNotice(`Downloaded ${detail.reports.length} report file(s).`);
      }
      load();
    } catch (err) {
      setGenerateError(err instanceof ApiError ? err.message : "Could not generate the reports.");
    } finally {
      setGenerating(false);
    }
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Shipments Dashboard</h1>
          <p className="ui-label">A live view of orders across the shipping lifecycle.</p>
        </div>
        <button type="button" className="btn btn-primary" onClick={handleGenerateAndDownload} disabled={generating}>
          {generating ? "Generating…" : "Generate & download reports"}
        </button>
      </div>

      {generateError && <div className="banner banner-error">{generateError}</div>}
      {generateNotice && <div className="banner banner-success">{generateNotice}</div>}

      {error && (
        <div className="error-state">
          Couldn't load the dashboard. <button className="btn" onClick={load}>Retry</button>
        </div>
      )}

      {!error && (
        <div className="sheet">
          <div className="sheet-body">
            {activeTab === "FOR_SHIPPING" && <ForShippingTable rows={forShipping} />}
            {activeTab === "SHIPPED" && <ShippedTable rows={shipped} />}
            {activeTab === "TRACKING" && <TrackingTable rows={tracking} />}
            {activeTab === "REMOVED_CANCELLED" && <RemovedCancelledTable rows={removedCancelled} />}
            {activeTab === "SMART_CHARGES" && <SmartChargesPlaceholder />}
          </div>
          <div className="sheet-tabs">
            {TABS.map((tab) => (
              <button
                key={tab.key}
                type="button"
                className={`sheet-tab${activeTab === tab.key ? " active" : ""}`}
                onClick={() => setActiveTab(tab.key)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function Loading() {
  return (
    <div className="stack" style={{ padding: "1.5rem" }}>
      <div className="skeleton" style={{ height: "1.5rem" }} />
      <div className="skeleton" style={{ height: "1.5rem" }} />
      <div className="skeleton" style={{ height: "1.5rem" }} />
    </div>
  );
}

function ForShippingTable({ rows }: { rows: ForShippingRow[] | null }) {
  if (!rows) return <Loading />;
  if (rows.length === 0) return <div className="empty-state">No orders waiting to ship.</div>;
  return (
    <table className="data-table">
      <thead>
        <tr>
          <th>Order Number</th>
          <th>Recipient</th>
          <th>State</th>
          <th>City</th>
          <th>Sale Entry</th>
          <th>Eligible Ship</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id}>
            <td>{r.contract_number}</td>
            <td>{r.shipping_recipient_name}</td>
            <td>{r.state}</td>
            <td>{r.city ?? "—"}</td>
            <td>{r.sale_entry_date}</td>
            <td>{r.eligible_ship_at.slice(0, 10)}</td>
            <td><StatusBadge status={r.order_status} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ShippedTable({ rows }: { rows: ShippedRow[] | null }) {
  if (!rows) return <Loading />;
  if (rows.length === 0) return <div className="empty-state">No shipped orders yet.</div>;
  return (
    <table className="data-table">
      <thead>
        <tr>
          <th>Bill To - Name</th>
          <th>Order Date</th>
          <th>Processed Date (Shipping)</th>
          <th>Order Number</th>
          <th>Carrier</th>
          <th>Tracking Number</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.orderId}>
            <td>{r.billToName}</td>
            <td>{r.sale_date ?? "—"}</td>
            <td>{r.label_created_at ? r.label_created_at.slice(0, 10) : "—"}</td>
            <td>{r.contract_number}</td>
            <td>{r.carrier ?? "—"}</td>
            <td>{r.tracking_number ?? "—"}</td>
            <td><StatusBadge status={r.normalized_status} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function TrackingTable({ rows }: { rows: TrackingRow[] | null }) {
  if (!rows) return <Loading />;
  if (rows.length === 0) return <div className="empty-state">No tracked shipments yet.</div>;
  return (
    <table className="data-table">
      <thead>
        <tr>
          <th>Order Number</th>
          <th>Recipient</th>
          <th>Carrier</th>
          <th>Tracking Number</th>
          <th>Status</th>
          <th>Carrier Status</th>
          <th>Last Synced</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>
            <td>{r.contract_number}</td>
            <td>{r.shipping_recipient_name}</td>
            <td>{r.carrier ?? "—"}</td>
            <td>{r.tracking_number ?? "—"}</td>
            <td><StatusBadge status={r.normalized_status} /></td>
            <td>{r.provider_status ?? "—"}</td>
            <td>{r.last_synced_at ? new Date(r.last_synced_at).toLocaleString() : "—"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function RemovedCancelledTable({ rows }: { rows: RemovedCancelledRow[] | null }) {
  if (!rows) return <Loading />;
  if (rows.length === 0) return <div className="empty-state">No removed or canceled orders.</div>;
  return (
    <table className="data-table">
      <thead>
        <tr>
          <th>Order Number</th>
          <th>Recipient</th>
          <th>State</th>
          <th>Status</th>
          <th>Updated</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id}>
            <td>{r.contract_number}</td>
            <td>{r.shipping_recipient_name}</td>
            <td>{r.state}</td>
            <td><StatusBadge status={r.order_status} /></td>
            <td>{new Date(r.updated_at).toLocaleString()}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function SmartChargesPlaceholder() {
  return (
    <div className="empty-state">
      Not available yet — this app doesn't track billing/invoice data (Milestone 7).
    </div>
  );
}
