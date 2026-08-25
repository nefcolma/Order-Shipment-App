import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../../lib/api";
import StatusBadge from "../../components/StatusBadge";

type TabKey = "for-shipping" | "shipped" | "tracking" | "removed-cancelled";

const TABS: { key: TabKey; label: string }[] = [
  { key: "for-shipping", label: "For Shipping" },
  { key: "shipped", label: "Shipped" },
  { key: "tracking", label: "Tracking" },
  { key: "removed-cancelled", label: "Removed/Cancelled" },
];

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
  category: "SMART" | "LEGACY" | null;
}

// Same two filters as the staff Shipments Dashboard (src/pages/
// ShipmentsDashboardPage.tsx) — kept in sync per the standing rule that
// Home/Shipments Dashboard changes apply across staff, worker, and Smart
// Access alike. "General" means orders.category IS NULL (imported before
// category tracking existed); the status list is deliberately just these 3
// values, not the full normalized-status enum.
type GroupFilter = "ALL" | "SMART" | "LEGACY" | "GENERAL";
type StatusFilter = "ALL" | "PRE_TRANSIT" | "DELIVERED" | "UNKNOWN";

function matchesGroupFilter(category: "SMART" | "LEGACY" | null | undefined, filter: GroupFilter): boolean {
  if (filter === "ALL") return true;
  if (filter === "GENERAL") return category == null;
  return category === filter;
}

function matchesStatusFilter(status: string | null | undefined, filter: StatusFilter): boolean {
  return filter === "ALL" || status === filter;
}

// Matches against whichever of Order Number / Tracking Number a row
// actually has — kept identical to the staff Shipments Dashboard's helper
// of the same name.
function matchesSearch(
  row: { orderNumber?: string | null; trackingNumber?: string | null },
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (row.orderNumber ?? "").toLowerCase().includes(q) || (row.trackingNumber ?? "").toLowerCase().includes(q);
}

// Same Group/Status/search filter bar as the staff Shipments Dashboard —
// kept in sync per the standing cross-realm parity rule.
function FiltersBar({
  groupFilter,
  onGroupFilterChange,
  statusFilter,
  onStatusFilterChange,
  showStatusFilter,
  searchQuery,
  onSearchChange,
}: {
  groupFilter: GroupFilter;
  onGroupFilterChange: (v: GroupFilter) => void;
  statusFilter: StatusFilter;
  onStatusFilterChange: (v: StatusFilter) => void;
  showStatusFilter: boolean;
  searchQuery: string;
  onSearchChange: (v: string) => void;
}) {
  return (
    <div className="stack" style={{ gap: "0.6rem" }}>
      <div className="row" style={{ gap: "1rem", alignItems: "center" }}>
        <label className="row" style={{ gap: "0.4rem", alignItems: "center" }}>
          <span className="ui-label">Group</span>
          <select
            value={groupFilter}
            onChange={(e) => onGroupFilterChange(e.target.value as GroupFilter)}
            style={{ padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
          >
            <option value="ALL">All</option>
            <option value="SMART">Smart</option>
            <option value="LEGACY">Legacy</option>
            <option value="GENERAL">General</option>
          </select>
        </label>
        {showStatusFilter && (
          <label className="row" style={{ gap: "0.4rem", alignItems: "center" }}>
            <span className="ui-label">Status</span>
            <select
              value={statusFilter}
              onChange={(e) => onStatusFilterChange(e.target.value as StatusFilter)}
              style={{ padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
            >
              <option value="ALL">All</option>
              <option value="PRE_TRANSIT">Pre Transit</option>
              <option value="DELIVERED">Delivered</option>
              <option value="UNKNOWN">Unknown</option>
            </select>
          </label>
        )}
      </div>
      <input
        type="search"
        value={searchQuery}
        onChange={(e) => onSearchChange(e.target.value)}
        placeholder="Search by Order Number or Tracking Number…"
        style={{
          width: "100%",
          maxWidth: "24rem",
          padding: "0.4rem 0.6rem",
          border: "1px solid var(--color-border)",
          borderRadius: "var(--radius-md)",
        }}
      />
    </div>
  );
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

interface ShippedRow extends CommonOrderFields {
  orderId: string;
  contract_number: string;
  sale_date: string | null;
  label_created_at: string | null;
  carrier: string | null;
  tracking_number: string | null;
  normalized_status: string;
  combinedIndividual: "Combined" | "Individual";
  invoice_sent: "YES" | "NO" | null;
  sync_flag: "NEW" | "UPDATED" | null;
}

interface TrackingRow {
  orderNumber: string;
  category: "SMART" | "LEGACY" | null;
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

function Loading() {
  return (
    <div className="stack" style={{ padding: "1.5rem" }}>
      <div className="skeleton" style={{ height: "1.5rem" }} />
      <div className="skeleton" style={{ height: "1.5rem" }} />
    </div>
  );
}

// The Order Status column shows the same "Hold"/"Awaiting Shipment"
// terminology as the staff For Shipping tab, just as plain text — no
// dropdown, since Smart Access is read-only.
function forShippingStatusLabel(status: string): string {
  return status === "ON_HOLD" ? "Hold" : "Awaiting Shipment";
}

// Read-only mirror of the staff Shipments Dashboard (same 4 tabs, same
// data via worker/routes/smartAccess.ts's shared build*Payload functions)
// — no checkboxes, no editable cells, no action buttons (Sync now,
// Refresh tracking, Generate & download reports, mark-as-shipped, status
// changes). Every mutation surface from the staff version is simply
// omitted rather than disabled, so there's no risk of a stray control
// leaking a write path into a realm gated only by a shared password.
export default function SmartAccessShipmentsDashboardPage() {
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
  const [groupFilter, setGroupFilter] = useState<GroupFilter>("ALL");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState("");

  const filteredForShipping =
    forShipping?.filter(
      (r) => matchesGroupFilter(r.category, groupFilter) && matchesSearch({ orderNumber: r.contract_number }, searchQuery),
    ) ?? null;
  const filteredShipped =
    shipped?.filter(
      (r) =>
        matchesGroupFilter(r.category, groupFilter) &&
        matchesStatusFilter(r.normalized_status, statusFilter) &&
        matchesSearch({ orderNumber: r.contract_number, trackingNumber: r.tracking_number }, searchQuery),
    ) ?? null;
  const filteredTracking =
    tracking?.filter(
      (r) =>
        matchesGroupFilter(r.category, groupFilter) &&
        matchesStatusFilter(r.status, statusFilter) &&
        matchesSearch({ orderNumber: r.orderNumber, trackingNumber: r.trackingReference }, searchQuery),
    ) ?? null;
  const filteredRemovedCancelled =
    removedCancelled?.filter(
      (r) => matchesGroupFilter(r.category, groupFilter) && matchesSearch({ orderNumber: r.contract_number }, searchQuery),
    ) ?? null;

  function setActiveTab(tab: TabKey) {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("tab", tab);
      return next;
    });
  }

  useEffect(() => {
    setError(false);
    Promise.all([
      api.get<{ todayDateKey: string; total: number; orders: ForShippingRow[] }>("/smart-access/data/shipments-dashboard/for-shipping"),
      api.get<ShippedRow[]>("/smart-access/data/shipments-dashboard/shipped"),
      api.get<TrackingRow[]>("/smart-access/data/shipments-dashboard/tracking"),
      api.get<RemovedCancelledRow[]>("/smart-access/data/shipments-dashboard/removed-cancelled"),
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
  }, []);

  return (
    <div className="stack page-fill">
      <div className="page-header">
        <div>
          <h1>Shipments Dashboard</h1>
          <p className="ui-label">A live, read-only view of orders across the shipping lifecycle.</p>
          {todayDateKey && (
            <p className="ui-label">
              Date Today: {todayDateKey}
              {forShippingTotal !== null && ` · Total: ${forShippingTotal}`}
            </p>
          )}
        </div>
      </div>

      <FiltersBar
        groupFilter={groupFilter}
        onGroupFilterChange={setGroupFilter}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        showStatusFilter={activeTab === "shipped" || activeTab === "tracking"}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
      />

      {error && <div className="error-state">Couldn't load the dashboard.</div>}

      {!error && (
        <div className="sheet">
          <div className="sheet-body">
            {activeTab === "for-shipping" && <ForShippingTable rows={filteredForShipping} />}
            {activeTab === "shipped" && <ShippedTable rows={filteredShipped} />}
            {activeTab === "tracking" && <TrackingTable rows={filteredTracking} />}
            {activeTab === "removed-cancelled" && <RemovedCancelledTable rows={filteredRemovedCancelled} />}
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

function ForShippingTable({ rows }: { rows: ForShippingRow[] | null }) {
  if (!rows) return <Loading />;
  if (rows.length === 0) return <div className="empty-state">No orders waiting to ship.</div>;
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
            <td>{forShippingStatusLabel(r.order_status)}</td>
            <td>{r.contract_number}</td>
            <td>{r.primary_street_address ?? "—"}</td>
            <td>{r.city ?? "—"}</td>
            <td>{r.state}</td>
            <td>{r.shipToCountry}</td>
            <td>{r.shipToName}</td>
            <td>{r.zip ?? "—"}</td>
            <td>{r.primary_phone_raw ?? "—"}</td>
            <td>{r.special_comments ?? "—"}</td>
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
            <td>
              {r.sync_flag && (
                <span
                  style={{
                    display: "inline-block",
                    padding: "0.1rem 0.45rem",
                    borderRadius: "999px",
                    fontSize: "0.7rem",
                    fontWeight: 600,
                    color: "white",
                    background: r.sync_flag === "NEW" ? "var(--color-success)" : "var(--color-accent)",
                    marginRight: "0.4rem",
                  }}
                >
                  {r.sync_flag === "NEW" ? "New" : "Updated"}
                </span>
              )}
              {r.billToName}
            </td>
            <td>{r.sale_date ?? "—"}</td>
            <td>{r.label_created_at ? r.label_created_at.slice(0, 10) : "—"}</td>
            <td>{r.contract_number}</td>
            <td>{r.primary_street_address ?? "—"}</td>
            <td>{r.city ?? "—"}</td>
            <td>{r.state}</td>
            <td>{r.shipToCountry}</td>
            <td>{r.shipToName}</td>
            <td>{r.invoice_sent === "YES" ? "Yes" : r.invoice_sent === "NO" ? "No" : "—"}</td>
            <td>{r.combinedIndividual}</td>
            <td>{r.special_comments ?? "—"}</td>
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
            <td>{r.special_comments ?? "—"}</td>
            <td>{new Date(r.updated_at).toLocaleString()}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
