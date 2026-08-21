import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { api, ApiError } from "../lib/api";
import StatusBadge from "../components/StatusBadge";

type TabKey = "for-shipping" | "batches" | "shipped" | "tracking" | "removed-cancelled" | "smart-charges";

const TABS: { key: TabKey; label: string }[] = [
  { key: "for-shipping", label: "For Shipping" },
  { key: "batches", label: "Batches" },
  { key: "shipped", label: "Shipped" },
  { key: "tracking", label: "Tracking" },
  { key: "removed-cancelled", label: "Removed/Cancelled" },
  { key: "smart-charges", label: "Smart Charges" },
];

// Common address/contact fields mirrored on every tab, matching the
// user's own internal tracking workbook columns.
interface CommonOrderFields {
  billToName: string;
  shipToName: string;
  primary_street_address: string | null;
  city: string | null;
  state: string;
  shipToCountry: string;
  zip: string | null;
  primary_phone_raw: string | null;
  special_comments: string | null;
}

interface ForShippingRow extends CommonOrderFields {
  id: string;
  contract_number: string;
  sale_date: string | null;
  eligible_ship_at: string;
  order_status: string;
  daysBeforeShipping: number;
  forShippingToday: "Yes" | "Not Yet";
}

interface ForShippingResponse {
  todayDateKey: string;
  total: number;
  orders: ForShippingRow[];
}

interface ShippedRow extends CommonOrderFields {
  orderId: string;
  shipmentId: string;
  contract_number: string;
  sale_date: string | null;
  label_created_at: string | null;
  carrier: string | null;
  tracking_number: string | null;
  normalized_status: string;
  combinedIndividual: "Combined" | "Individual";
  invoice: string | null;
}

// Deliberately just 3 fields — "Tracking" is the simplified view; the full
// detail (address, carrier, remarks, etc.) lives in the Shipped tab.
interface TrackingRow {
  orderNumber: string;
  trackingReference: string | null;
  status: string;
}

interface RemovedCancelledRow extends CommonOrderFields {
  id: string;
  contract_number: string;
  sale_date: string | null;
  eligible_ship_at: string;
  order_status: string;
  updated_at: string;
  daysBeforeShipping: number;
  forShippingToday: "Yes" | "Not Yet";
}

export default function ShipmentsDashboardPage() {
  const [params, setParams] = useSearchParams();
  const requestedTab = params.get("tab") as TabKey | null;
  const activeTab: TabKey = TABS.some((t) => t.key === requestedTab) ? (requestedTab as TabKey) : "for-shipping";

  const [forShipping, setForShipping] = useState<ForShippingRow[] | null>(null);
  const [todayDateKey, setTodayDateKey] = useState<string | null>(null);
  const [forShippingTotal, setForShippingTotal] = useState<number | null>(null);
  const [shipped, setShipped] = useState<ShippedRow[] | null>(null);
  const [tracking, setTracking] = useState<TrackingRow[] | null>(null);
  const [removedCancelled, setRemovedCancelled] = useState<RemovedCancelledRow[] | null>(null);
  const [error, setError] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [generateNotice, setGenerateNotice] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState<string | null>(null);
  const [shippingToday, setShippingToday] = useState(false);
  const [shipTodayError, setShipTodayError] = useState<string | null>(null);
  const [shipTodayNotice, setShipTodayNotice] = useState<string | null>(null);

  function setActiveTab(tab: TabKey) {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("tab", tab);
      return next;
    });
  }

  function load() {
    setError(false);
    Promise.all([
      api.get<ForShippingResponse>("/shipments-dashboard/for-shipping"),
      api.get<ShippedRow[]>("/shipments-dashboard/shipped"),
      api.get<TrackingRow[]>("/shipments-dashboard/tracking"),
      api.get<RemovedCancelledRow[]>("/shipments-dashboard/removed-cancelled"),
    ])
      .then(([fs, sh, tr, rc]) => {
        setForShipping(fs.orders);
        setTodayDateKey(fs.todayDateKey);
        setForShippingTotal(fs.total);
        setShipped(sh);
        setTracking(tr);
        setRemovedCancelled(rc);
      })
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
  }, []);

  function downloadReport(batchId: string, reportId: string, templateKey: string, businessDate: string) {
    const a = document.createElement("a");
    a.href = `/api/v1/shipping-batches/${batchId}/reports/${reportId}/download`;
    a.download = `${templateKey}_${businessDate}.xlsx`;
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
      const detail = await api.get<{ business_date: string; reports: { id: string; template_key: string }[] }>(
        `/shipping-batches/${batch.id}`,
      );
      if (detail.reports.length === 0) {
        setGenerateNotice("No report files were generated — there may be nothing eligible to ship right now.");
      } else {
        for (const r of detail.reports) downloadReport(batch.id, r.id, r.template_key, detail.business_date);
        setGenerateNotice(`Downloaded ${detail.reports.length} report file(s), dated ${detail.business_date}.`);
      }
      load();
    } catch (err) {
      setGenerateError(err instanceof ApiError ? err.message : "Could not generate the reports.");
    } finally {
      setGenerating(false);
    }
  }

  function toggleSelected(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // ON_HOLD rows are shown for visibility but can't be shipped — shipping
  // something still legally on hold would violate the state hold period
  // this app enforces — so select-all only ever picks up shippable rows.
  function toggleSelectAll() {
    setSelectedIds((prev) => {
      const shippable = (forShipping ?? []).filter((r) => r.order_status !== "ON_HOLD");
      if (shippable.length === 0) return prev;
      const allSelected = shippable.every((r) => prev.has(r.id));
      return allSelected ? new Set() : new Set(shippable.map((r) => r.id));
    });
  }

  async function markShipped(orderIds: string[]) {
    await api.post("/orders/mark-shipped", { orderIds });
    load();
  }

  async function handleMarkShipped() {
    if (selectedIds.size === 0) return;
    setMarking(true);
    setMarkError(null);
    try {
      await markShipped([...selectedIds]);
      setSelectedIds(new Set());
    } catch (err) {
      setMarkError(err instanceof ApiError ? err.message : "Could not mark the selected orders as shipped.");
    } finally {
      setMarking(false);
    }
  }

  // "Ship Today's Orders" — a one-click shortcut over the ones already due
  // today (forShippingToday === "Yes"), independent of whatever the
  // checkboxes currently have selected.
  async function handleShipToday() {
    const idsToday = (forShipping ?? []).filter((r) => r.order_status !== "ON_HOLD" && r.forShippingToday === "Yes").map((r) => r.id);
    if (idsToday.length === 0) {
      setShipTodayNotice("No orders are due to ship today.");
      return;
    }
    setShippingToday(true);
    setShipTodayError(null);
    setShipTodayNotice(null);
    try {
      await markShipped(idsToday);
      setShipTodayNotice(`Moved ${idsToday.length} order(s) to Shipped and Tracking.`);
    } catch (err) {
      setShipTodayError(err instanceof ApiError ? err.message : "Could not ship today's orders.");
    } finally {
      setShippingToday(false);
    }
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Shipments Dashboard</h1>
          <p className="ui-label">A live view of orders across the shipping lifecycle.</p>
          {todayDateKey && (
            <p className="ui-label">
              Date Today: {todayDateKey}
              {forShippingTotal !== null && ` · Total: ${forShippingTotal}`}
            </p>
          )}
        </div>
        {activeTab === "shipped" && (
          <button type="button" className="btn btn-primary" onClick={handleGenerateAndDownload} disabled={generating}>
            {generating ? "Generating…" : "Generate & download reports"}
          </button>
        )}
      </div>

      {activeTab === "shipped" && generateError && <div className="banner banner-error">{generateError}</div>}
      {activeTab === "shipped" && generateNotice && <div className="banner banner-success">{generateNotice}</div>}

      {error && (
        <div className="error-state">
          Couldn't load the dashboard. <button className="btn" onClick={load}>Retry</button>
        </div>
      )}

      {!error && (
        <div className="sheet">
          <div className="sheet-body">
            {activeTab === "for-shipping" && (
              <ForShippingTable
                rows={forShipping}
                selectedIds={selectedIds}
                onToggle={toggleSelected}
                onToggleAll={toggleSelectAll}
                onMarkShipped={handleMarkShipped}
                marking={marking}
                markError={markError}
                onShipToday={handleShipToday}
                shippingToday={shippingToday}
                shipTodayError={shipTodayError}
                shipTodayNotice={shipTodayNotice}
              />
            )}
            {activeTab === "batches" && <BatchesTab />}
            {activeTab === "shipped" && <ShippedTable rows={shipped} onTrackingNumberAdded={load} />}
            {activeTab === "tracking" && <TrackingTable rows={tracking} />}
            {activeTab === "removed-cancelled" && <RemovedCancelledTable rows={removedCancelled} />}
            {activeTab === "smart-charges" && <SmartChargesTab />}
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

/** Free-text "Remarks" cell — saves on blur/Enter, used across every tab. */
function EditableRemarks({ orderId, value }: { orderId: string; value: string | null }) {
  const [text, setText] = useState(value ?? "");
  const [saving, setSaving] = useState(false);

  async function save() {
    if (text === (value ?? "")) return;
    setSaving(true);
    try {
      await api.patch(`/orders/${orderId}/remarks`, { special_comments: text });
    } finally {
      setSaving(false);
    }
  }

  return (
    <input
      value={text}
      disabled={saving}
      placeholder="Add a note…"
      onChange={(e) => setText(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
      style={{ width: "10rem", padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
    />
  );
}

function ForShippingTable({
  rows,
  selectedIds,
  onToggle,
  onToggleAll,
  onMarkShipped,
  marking,
  markError,
  onShipToday,
  shippingToday,
  shipTodayError,
  shipTodayNotice,
}: {
  rows: ForShippingRow[] | null;
  selectedIds: Set<string>;
  onToggle: (id: string) => void;
  onToggleAll: () => void;
  onMarkShipped: () => void;
  marking: boolean;
  markError: string | null;
  onShipToday: () => void;
  shippingToday: boolean;
  shipTodayError: string | null;
  shipTodayNotice: string | null;
}) {
  if (!rows) return <Loading />;
  if (rows.length === 0) return <div className="empty-state">No orders waiting to ship.</div>;
  const shippable = rows.filter((r) => r.order_status !== "ON_HOLD");
  const allSelected = shippable.length > 0 && shippable.every((r) => selectedIds.has(r.id));
  return (
    <div className="stack" style={{ padding: "0.75rem 0 0" }}>
      <div className="row" style={{ justifyContent: "space-between", padding: "0 0.75rem" }}>
        <div className="row">
          {shipTodayError && <span style={{ color: "var(--color-danger)", fontSize: "0.85rem" }}>{shipTodayError}</span>}
          {shipTodayNotice && <span className="ui-label">{shipTodayNotice}</span>}
        </div>
        <button type="button" className="btn" onClick={onShipToday} disabled={shippingToday}>
          {shippingToday ? "Shipping…" : "Ship Today's Orders"}
        </button>
      </div>
      {selectedIds.size > 0 && (
        <div className="row" style={{ justifyContent: "space-between", padding: "0 0.75rem" }}>
          <span className="ui-label">{selectedIds.size} order(s) selected</span>
          <div className="row">
            {markError && <span style={{ color: "var(--color-danger)", fontSize: "0.85rem" }}>{markError}</span>}
            <button type="button" className="btn btn-primary" onClick={onMarkShipped} disabled={marking}>
              {marking ? "Marking…" : `Mark ${selectedIds.size} as Shipped`}
            </button>
          </div>
        </div>
      )}
      <table className="data-table">
        <thead>
          <tr>
            <th>
              <input type="checkbox" checked={allSelected} onChange={onToggleAll} />
            </th>
            <th>Bill To - Name</th>
            <th>Order Date</th>
            <th>Expected Ship Date</th>
            <th>Days before shipping</th>
            <th>For shipping today?</th>
            <th>Order Status</th>
            <th>Order Number</th>
            <th>Ship To Address 1</th>
            <th>Ship To City</th>
            <th>Ship To State</th>
            <th>Ship To Country</th>
            <th>Ship To - Name</th>
            <th>ZIP Code</th>
            <th>Phone Number</th>
            <th>Remarks</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const onHold = r.order_status === "ON_HOLD";
            return (
              <tr key={r.id}>
                <td>
                  <input
                    type="checkbox"
                    checked={selectedIds.has(r.id)}
                    disabled={onHold}
                    title={onHold ? "Still within its state hold period — can't be shipped yet." : undefined}
                    onChange={() => onToggle(r.id)}
                  />
                </td>
                <td>{r.billToName}</td>
                <td>{r.sale_date ?? "—"}</td>
                <td>{r.eligible_ship_at.slice(0, 10)}</td>
                <td>{r.daysBeforeShipping}</td>
                <td>{r.forShippingToday}</td>
                <td><StatusBadge status={r.order_status} /></td>
                <td>{r.contract_number}</td>
                <td>{r.primary_street_address ?? "—"}</td>
                <td>{r.city ?? "—"}</td>
                <td>{r.state}</td>
                <td>{r.shipToCountry}</td>
                <td>{r.shipToName}</td>
                <td>{r.zip ?? "—"}</td>
                <td>{r.primary_phone_raw ?? "—"}</td>
                <td><EditableRemarks orderId={r.id} value={r.special_comments} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ShippedTable({ rows, onTrackingNumberAdded }: { rows: ShippedRow[] | null; onTrackingNumberAdded: () => void }) {
  const [editingOrderId, setEditingOrderId] = useState<string | null>(null);
  const [trackingInput, setTrackingInput] = useState("");
  const [carrierInput, setCarrierInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);
  const [rowWarning, setRowWarning] = useState<string | null>(null);

  if (!rows) return <Loading />;
  if (rows.length === 0) return <div className="empty-state">No shipped orders yet.</div>;

  async function submitTrackingNumber(shipmentId: string) {
    if (!trackingInput.trim()) return;
    setSaving(true);
    setRowError(null);
    try {
      const res = await api.patch<{ easypostRegistered: boolean; easypostError: string | null }>(
        `/shipments/${shipmentId}/tracking-number`,
        { tracking_number: trackingInput.trim(), carrier: carrierInput.trim() || undefined },
      );
      setEditingOrderId(null);
      setTrackingInput("");
      setCarrierInput("");
      if (!res.easypostRegistered) {
        setRowWarning("Tracking number saved, but EasyPost couldn't register it — status won't update automatically for this shipment.");
      }
      onTrackingNumberAdded();
    } catch (err) {
      setRowError(err instanceof ApiError ? err.message : "Could not save the tracking number.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="stack" style={{ padding: 0 }}>
      {rowWarning && (
        <div className="banner banner-warning" style={{ margin: "0.75rem 0.75rem 0" }}>
          {rowWarning}
        </div>
      )}
      <table className="data-table">
        <thead>
          <tr>
            <th>Bill To - Name</th>
            <th>Order Date</th>
            <th>Processed Date (Shipping)</th>
            <th>Order Number</th>
            <th>Ship To Address 1</th>
            <th>Ship To City</th>
            <th>Ship To State</th>
            <th>Ship To Country</th>
            <th>Ship To - Name</th>
            <th>Invoice</th>
            <th>Combined/Individual</th>
            <th>Remarks</th>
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
              <td>{r.primary_street_address ?? "—"}</td>
              <td>{r.city ?? "—"}</td>
              <td>{r.state}</td>
              <td>{r.shipToCountry}</td>
              <td>{r.shipToName}</td>
              <td>{r.invoice ?? "—"}</td>
              <td>{r.combinedIndividual}</td>
              <td><EditableRemarks orderId={r.orderId} value={r.special_comments} /></td>
              <td>{r.carrier ?? "—"}</td>
              <td>
                {r.tracking_number ? (
                  r.tracking_number
                ) : editingOrderId === r.orderId ? (
                  <div className="row" style={{ flexWrap: "nowrap", gap: "0.35rem" }}>
                    <input
                      autoFocus
                      placeholder="Tracking #"
                      value={trackingInput}
                      onChange={(e) => setTrackingInput(e.target.value)}
                      style={{ width: "9rem", padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
                    />
                    <input
                      placeholder="Carrier"
                      value={carrierInput}
                      onChange={(e) => setCarrierInput(e.target.value)}
                      style={{ width: "6rem", padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
                    />
                    <button type="button" className="btn btn-primary" disabled={saving} onClick={() => submitTrackingNumber(r.shipmentId)}>
                      {saving ? "…" : "Save"}
                    </button>
                    <button type="button" className="btn" onClick={() => setEditingOrderId(null)}>
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setEditingOrderId(r.orderId);
                      setTrackingInput("");
                      setCarrierInput("");
                      setRowError(null);
                    }}
                  >
                    Add tracking number
                  </button>
                )}
                {editingOrderId === r.orderId && rowError && (
                  <div style={{ color: "var(--color-danger)", fontSize: "0.8rem", marginTop: "0.25rem" }}>{rowError}</div>
                )}
              </td>
              <td><StatusBadge status={r.normalized_status} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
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
          <th>Tracking Reference</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.orderNumber}>
            <td>{r.orderNumber}</td>
            <td>{r.trackingReference ?? "—"}</td>
            <td><StatusBadge status={r.status} /></td>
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
          <th>Bill To - Name</th>
          <th>Order Date</th>
          <th>Expected Ship Date</th>
          <th>Days before shipping</th>
          <th>For shipping today?</th>
          <th>Order Status</th>
          <th>Order Number</th>
          <th>Ship To Address 1</th>
          <th>Ship To City</th>
          <th>Ship To State</th>
          <th>Ship To Country</th>
          <th>Ship To - Name</th>
          <th>ZIP Code</th>
          <th>Phone Number</th>
          <th>Remarks</th>
          <th>Updated</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id}>
            <td>{r.billToName}</td>
            <td>{r.sale_date ?? "—"}</td>
            <td>{r.eligible_ship_at.slice(0, 10)}</td>
            <td>{r.daysBeforeShipping}</td>
            <td>{r.forShippingToday}</td>
            <td><StatusBadge status={r.order_status} /></td>
            <td>{r.contract_number}</td>
            <td>{r.primary_street_address ?? "—"}</td>
            <td>{r.city ?? "—"}</td>
            <td>{r.state}</td>
            <td>{r.shipToCountry}</td>
            <td>{r.shipToName}</td>
            <td>{r.zip ?? "—"}</td>
            <td>{r.primary_phone_raw ?? "—"}</td>
            <td><EditableRemarks orderId={r.id} value={r.special_comments} /></td>
            <td>{new Date(r.updated_at).toLocaleString()}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

interface SmartChargeRow {
  id: string;
  sort_order: number;
  label: string;
  amount: number | null;
  is_header: number;
  code: string | null;
}

// Editable reference table of fixed fees. Rows with a non-null `code` are
// the real product lines read by the bulk shipping report generator
// (worker/lib/bulkShippingReport.ts) — label/amount stay editable so a
// price change here shows up in the next generated report, but the row
// itself can't be deleted (blocked server-side, disabled here too).
function SmartChargesTab() {
  const [rows, setRows] = useState<SmartChargeRow[] | null>(null);
  const [error, setError] = useState(false);
  const [adding, setAdding] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  function load() {
    setError(false);
    api
      .get<SmartChargeRow[]>("/smart-charges")
      .then(setRows)
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
  }, []);

  async function updateRow(id: string, patch: { label?: string; amount?: number | null }) {
    setRows((prev) => (prev ? prev.map((r) => (r.id === id ? { ...r, ...patch } : r)) : prev));
    await api.patch(`/smart-charges/${id}`, patch).catch(() => load());
  }

  async function addRow() {
    setAdding(true);
    try {
      await api.post("/smart-charges", { label: "New item", amount: 0 });
      load();
    } finally {
      setAdding(false);
    }
  }

  async function deleteRow(id: string) {
    setDeleteError(null);
    try {
      await api.delete(`/smart-charges/${id}`);
      setRows((prev) => (prev ? prev.filter((r) => r.id !== id) : prev));
    } catch (err) {
      setDeleteError(err instanceof ApiError ? err.message : "Could not delete this row.");
    }
  }

  if (error) {
    return (
      <div className="error-state">
        Couldn't load Smart Charges. <button className="btn" onClick={load}>Retry</button>
      </div>
    );
  }
  if (!rows) return <Loading />;

  return (
    <div className="stack" style={{ padding: "0.75rem" }}>
      <p className="ui-label">
        Fixed fee reference list. Rows marked "Report line" are read directly by the 4 generated reports — label and
        amount stay editable, but they can't be deleted.
      </p>
      {deleteError && <div className="banner banner-error">{deleteError}</div>}
      <table className="data-table">
        <thead>
          <tr>
            <th>Item</th>
            <th>Amount</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td>
                <input
                  defaultValue={r.label}
                  onBlur={(e) => e.target.value.trim() && e.target.value !== r.label && updateRow(r.id, { label: e.target.value.trim() })}
                  style={{
                    width: "16rem",
                    padding: "0.25rem 0.5rem",
                    border: "1px solid var(--color-border)",
                    borderRadius: "var(--radius-md)",
                    fontWeight: r.is_header ? 600 : 400,
                  }}
                />
              </td>
              <td>
                {!r.is_header && (
                  <input
                    type="number"
                    step="0.01"
                    defaultValue={r.amount ?? ""}
                    onBlur={(e) => {
                      const next = e.target.value === "" ? null : Number(e.target.value);
                      if (next !== r.amount) updateRow(r.id, { amount: next });
                    }}
                    style={{ width: "7rem", padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
                  />
                )}
              </td>
              <td>
                {r.code ? (
                  <span className="micro-copy">Report line</span>
                ) : (
                  <button type="button" className="btn btn-danger" onClick={() => deleteRow(r.id)}>
                    Delete
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button type="button" className="btn" onClick={addRow} disabled={adding} style={{ alignSelf: "flex-start" }}>
        {adding ? "Adding…" : "Add row"}
      </button>
    </div>
  );
}

// --- Batches tab: the old standalone Shipping Batches page, unchanged ---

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

function BatchesTab() {
  const { user } = useAuth();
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
      .then(setBatches)
      .catch(() => setError(true));
  }

  useEffect(() => {
    loadBatches();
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

  function downloadReport(batchId: string, reportId: string, templateKey: string, businessDate: string) {
    const a = document.createElement("a");
    a.href = `/api/v1/shipping-batches/${batchId}/reports/${reportId}/download`;
    a.download = `${templateKey}_${businessDate}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function downloadAll(d: BatchDetail) {
    for (const r of d.reports) downloadReport(d.id, r.id, r.template_key, d.business_date);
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
    <div className="stack" style={{ padding: "0.75rem" }}>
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
      )}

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
