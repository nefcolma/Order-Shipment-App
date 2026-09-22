import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../../lib/api";
import StatusBadge from "../../components/StatusBadge";
import SplitShipmentLegend from "../../components/SplitShipmentLegend";
import DaysBeforeShipping from "../../components/DaysBeforeShipping";
import { PRIMARY_STATES, type PrimaryState } from "../../lib/primaryStates";
import { formatDateMMDDYYYY } from "../../lib/dateFormat";
import { forShippingDisplayStatus } from "../../lib/forShippingStatus";

type TabKey = "for-shipping" | "shipped" | "removed-cancelled";

const TABS: { key: TabKey; label: string }[] = [
  { key: "for-shipping", label: "For Shipping" },
  { key: "shipped", label: "Shipped" },
  { key: "removed-cancelled", label: "Removed/Cancelled" },
];

interface CommonOrderFields {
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
// Same 7 primary states + "Others" grouping as the Dashboard's By-state
// chart and the staff Shipments page (src/lib/primaryStates.ts).
type StateFilter = "ALL" | PrimaryState | "OTHERS";

// Group/State/Status/Search now travel to the backend as query params
// instead of being matched client-side here — kept in sync with the same
// fix on the staff Shipments Dashboard (see worker/routes/
// shipmentsDashboard.ts's DashboardFilters note: client-side filtering
// silently broke once total shipments passed the backend's LIST_LIMIT).

// Same Group/Status/search filter bar as the staff Shipments Dashboard —
// kept in sync per the standing cross-realm parity rule.
function FiltersBar({
  groupFilter,
  onGroupFilterChange,
  stateFilter,
  onStateFilterChange,
  statusFilter,
  onStatusFilterChange,
  showStatusFilter,
  searchQuery,
  onSearchChange,
}: {
  groupFilter: GroupFilter;
  onGroupFilterChange: (v: GroupFilter) => void;
  stateFilter: StateFilter;
  onStateFilterChange: (v: StateFilter) => void;
  statusFilter: StatusFilter;
  onStatusFilterChange: (v: StatusFilter) => void;
  showStatusFilter: boolean;
  searchQuery: string;
  onSearchChange: (v: string) => void;
}) {
  return (
    <div className="row" style={{ gap: "1rem" }}>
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
      <label className="row" style={{ gap: "0.4rem", alignItems: "center" }}>
        <span className="ui-label">State</span>
        <select
          value={stateFilter}
          onChange={(e) => onStateFilterChange(e.target.value as StateFilter)}
          style={{ padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
        >
          <option value="ALL">All</option>
          {PRIMARY_STATES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
          <option value="OTHERS">Others</option>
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
      <input
        type="search"
        value={searchQuery}
        onChange={(e) => onSearchChange(e.target.value)}
        placeholder="Search by name, Order Number, or Tracking Number…"
        style={{
          flex: "1 1 16rem",
          minWidth: "14rem",
          maxWidth: "24rem",
          padding: "0.4rem 0.6rem",
          border: "1px solid var(--color-border)",
          borderRadius: "var(--radius-md)",
        }}
      />
    </div>
  );
}

const TAB_LABELS: Record<TabKey, string> = { "for-shipping": "For Shipping", shipped: "Shipped", "removed-cancelled": "Removed/Cancelled" };

/** Mirrors the staff Shipments Dashboard's identical component — shown only when the active tab's own search came back empty but the term matches a real order on a different tab. */
function LocateHint({ activeTab, searchTerm, result }: { activeTab: TabKey; searchTerm: string; result: { forShipping: boolean; shipped: boolean; removedCancelled: boolean } }) {
  const otherTabs = (Object.keys(TAB_LABELS) as TabKey[]).filter((key) => key !== activeTab && result[key === "for-shipping" ? "forShipping" : key === "shipped" ? "shipped" : "removedCancelled"]);
  if (otherTabs.length === 0) return null;
  return (
    <div className="banner banner-warning">
      No match for "{searchTerm}" in {TAB_LABELS[activeTab]} — found in:{" "}
      {otherTabs.map((key, i) => (
        <span key={key}>
          {i > 0 && ", "}
          <Link to={`/smart-access/shipments-dashboard?tab=${key}`} style={{ fontWeight: 600 }}>
            {TAB_LABELS[key]}
          </Link>
        </span>
      ))}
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
  isSplitShipment: boolean;
  hold_override_days: number | null;
  hold_override_reason: string | null;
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
  invoiceNumber: string | null;
  sync_flag: "NEW" | "UPDATED" | null;
  isSplitShipment: boolean;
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

// The Order Status column shows the same computed "Hold"/"Awaiting
// Shipment" label as the staff For Shipping tab (forShippingDisplayStatus,
// src/lib/forShippingStatus.ts), just as plain text — no dropdown, since
// Smart Access is read-only.
function forShippingStatusLabel(order: ForShippingRow): string {
  return forShippingDisplayStatus(order);
}

// Read-only mirror of the staff Shipments Dashboard (same 4 tabs, same
// data via worker/routes/smartAccess.ts's shared build*Payload functions)
// — no checkboxes, no editable cells, no action buttons (Sync now,
// Refresh tracking, Generate & download reports, mark-as-shipped, status
// changes). Every mutation surface from the staff version is simply
// omitted rather than disabled, so there's no risk of a stray control
// leaking a write path into a realm gated only by a shared password.
export default function SmartAccessShipmentsDashboardPage() {
  // Tab switching lives in the sidebar dropdown (SidebarNavGroup.tsx),
  // mirroring the staff version — this page just reads `?tab=`.
  const [params] = useSearchParams();
  const requestedTab = params.get("tab") as TabKey | null;
  const activeTab: TabKey = TABS.some((t) => t.key === requestedTab) ? (requestedTab as TabKey) : "for-shipping";

  const [forShipping, setForShipping] = useState<ForShippingRow[] | null>(null);
  const [todayDateKey, setTodayDateKey] = useState<string | null>(null);
  const [forShippingTotal, setForShippingTotal] = useState<number | null>(null);
  const [shipped, setShipped] = useState<ShippedRow[] | null>(null);
  const [removedCancelled, setRemovedCancelled] = useState<RemovedCancelledRow[] | null>(null);
  const [error, setError] = useState(false);
  const [groupFilter, setGroupFilter] = useState<GroupFilter>("ALL");
  const [stateFilter, setStateFilter] = useState<StateFilter>("ALL");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [locateResult, setLocateResult] = useState<{ forShipping: boolean; shipped: boolean; removedCancelled: boolean } | null>(null);

  // Already filtered server-side (see the staff Shipments Dashboard's
  // identical fix) — kept these names to avoid touching every call site.
  const filteredForShipping = forShipping;
  const filteredShipped = shipped;
  const filteredRemovedCancelled = removedCancelled;

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchQuery.trim()), 300);
    return () => clearTimeout(t);
  }, [searchQuery]);

  useEffect(() => {
    setError(false);
    const common = new URLSearchParams();
    if (groupFilter !== "ALL") common.set("group", groupFilter);
    if (stateFilter !== "ALL") common.set("state", stateFilter);
    if (debouncedSearch) common.set("search", debouncedSearch);
    const shippedParams = new URLSearchParams(common);
    if (statusFilter !== "ALL") shippedParams.set("status", statusFilter);

    // Only the visible tab is fetched — same D1 rows_read fix as the staff
    // page (see migration 0014); For Shipping stays unconditional because
    // it's the cheap, fully-indexed one and the header's "Total" reads
    // from it on every tab.
    Promise.all([
      api.get<{ todayDateKey: string; total: number; orders: ForShippingRow[] }>(
        `/smart-access/data/shipments-dashboard/for-shipping?${common}`,
      ),
      activeTab === "shipped"
        ? api.get<ShippedRow[]>(`/smart-access/data/shipments-dashboard/shipped?${shippedParams}`)
        : Promise.resolve(null),
      activeTab === "removed-cancelled"
        ? api.get<RemovedCancelledRow[]>(`/smart-access/data/shipments-dashboard/removed-cancelled?${common}`)
        : Promise.resolve(null),
    ])
      .then(([fs, sh, rc]) => {
        setForShipping(fs.orders);
        setTodayDateKey(fs.todayDateKey);
        setForShippingTotal(fs.total);
        if (sh) setShipped(sh);
        if (rc) setRemovedCancelled(rc);
      })
      .catch(() => setError(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, groupFilter, stateFilter, statusFilter, debouncedSearch]);

  // Mirrors the staff Shipments Dashboard's identical fix (2026-09-07):
  // search is scoped to whichever tab is on screen, so a term matching a
  // real order on a *different* tab reads as "doesn't exist" here even
  // though it does. Only fires once the active tab's own search is empty.
  useEffect(() => {
    setLocateResult(null);
    if (!debouncedSearch) return;
    const currentRows = activeTab === "for-shipping" ? forShipping : activeTab === "shipped" ? shipped : removedCancelled;
    if (currentRows === null || currentRows.length > 0) return;
    let cancelled = false;
    api
      .get<{ forShipping: boolean; shipped: boolean; removedCancelled: boolean }>(
        `/smart-access/data/shipments-dashboard/locate?q=${encodeURIComponent(debouncedSearch)}`,
      )
      .then((res) => {
        if (!cancelled) setLocateResult(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeTab, debouncedSearch, forShipping, shipped, removedCancelled]);

  return (
    <div className="stack page-fill">
      <div className="page-header">
        <div>
          <h1>Shipments</h1>
          <p className="ui-label">
            A live, read-only view of orders across the shipping lifecycle
            {todayDateKey && ` · Date Today: ${todayDateKey}`}
            {forShippingTotal !== null && ` · Total: ${forShippingTotal}`}
          </p>
        </div>
      </div>

      <FiltersBar
        groupFilter={groupFilter}
        onGroupFilterChange={setGroupFilter}
        stateFilter={stateFilter}
        onStateFilterChange={setStateFilter}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        showStatusFilter={activeTab === "shipped"}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
      />

      {debouncedSearch && locateResult && <LocateHint activeTab={activeTab} searchTerm={debouncedSearch} result={locateResult} />}

      {error && <div className="error-state">Couldn't load the dashboard.</div>}

      {!error && (
        <div className="sheet">
          <div className="sheet-body">
            {activeTab === "for-shipping" && <ForShippingTable rows={filteredForShipping} />}
            {activeTab === "shipped" && <ShippedTable rows={filteredShipped} />}
            {activeTab === "removed-cancelled" && <RemovedCancelledTable rows={filteredRemovedCancelled} />}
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
    <>
    <table className="data-table sticky-col-ordernum-name">
      <thead>
        <tr>
          <th>Order Number</th>
          <th>Ship To - Name</th>
          <th>Order Date</th>
          <th>Expected Ship Date</th>
          <th>Days before shipping</th>
          <th>Order Status</th>
          <th>Ship To Address 1</th>
          <th>Ship To City</th>
          <th>Ship To State</th>
          <th>Ship To Country</th>
          <th>ZIP Code</th>
          <th>Phone Number</th>
          <th>Remarks</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id} className={r.isSplitShipment ? "row-split-shipment" : undefined}>
            <td>{r.contract_number}</td>
            <td>{r.shipToName}</td>
            <td>{r.sale_date ? formatDateMMDDYYYY(r.sale_date) : "—"}</td>
            <td>{formatDateMMDDYYYY(r.eligible_ship_at)}</td>
            <td><DaysBeforeShipping value={r.daysBeforeShipping} /></td>
            <td>{forShippingStatusLabel(r)}</td>
            <td>{r.primary_street_address ?? "—"}</td>
            <td>{r.city ?? "—"}</td>
            <td>{r.state}</td>
            <td>{r.shipToCountry}</td>
            <td>{r.zip ?? "—"}</td>
            <td>{r.primary_phone_raw ?? "—"}</td>
            <td>{r.special_comments ?? "—"}</td>
          </tr>
        ))}
      </tbody>
    </table>
    <SplitShipmentLegend show={rows.some((r) => r.isSplitShipment)} />
    </>
  );
}

function ShippedTable({ rows }: { rows: ShippedRow[] | null }) {
  if (!rows) return <Loading />;
  if (rows.length === 0) return <div className="empty-state">No shipped orders yet.</div>;
  return (
    <>
    <table className="data-table sticky-col-ordernum-name">
      <thead>
        <tr>
          <th>Order Number</th>
          <th>Ship To - Name</th>
          <th>Order Date</th>
          <th>Processed Date (Shipping)</th>
          <th>Ship To Address 1</th>
          <th>Ship To City</th>
          <th>Ship To State</th>
          <th>Ship To Country</th>
          <th>Invoice</th>
          <th>Invoice Number</th>
          <th>Combined/Individual</th>
          <th>Remarks</th>
          <th>Carrier</th>
          <th>Tracking Number</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.orderId} className={r.isSplitShipment ? "row-split-shipment" : undefined}>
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
              {r.contract_number}
            </td>
            <td>{r.shipToName}</td>
            <td>{r.sale_date ? formatDateMMDDYYYY(r.sale_date) : "—"}</td>
            <td>{r.label_created_at ? formatDateMMDDYYYY(r.label_created_at) : "—"}</td>
            <td>{r.primary_street_address ?? "—"}</td>
            <td>{r.city ?? "—"}</td>
            <td>{r.state}</td>
            <td>{r.shipToCountry}</td>
            <td>{r.invoice_sent === "YES" ? "Yes" : r.invoice_sent === "NO" ? "No" : "—"}</td>
            <td>{r.invoiceNumber ?? "—"}</td>
            <td>{r.combinedIndividual}</td>
            <td>{r.special_comments ?? "—"}</td>
            <td>{r.carrier ?? "—"}</td>
            <td>{r.tracking_number ?? "—"}</td>
            <td><StatusBadge status={r.normalized_status} /></td>
          </tr>
        ))}
      </tbody>
    </table>
    <SplitShipmentLegend show={rows.some((r) => r.isSplitShipment)} />
    </>
  );
}

function RemovedCancelledTable({ rows }: { rows: RemovedCancelledRow[] | null }) {
  if (!rows) return <Loading />;
  if (rows.length === 0) return <div className="empty-state">No removed or canceled orders.</div>;
  return (
    <table className="data-table sticky-col-ordernum-name">
      <thead>
        <tr>
          <th>Order Number</th>
          <th>Ship To - Name</th>
          <th>Order Date</th>
          <th>Expected Ship Date</th>
          <th>Days before shipping</th>
          <th>Order Status</th>
          <th>Ship To Address 1</th>
          <th>Ship To City</th>
          <th>Ship To State</th>
          <th>Ship To Country</th>
          <th>ZIP Code</th>
          <th>Phone Number</th>
          <th>Remarks</th>
          <th>Updated</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id}>
            <td>{r.contract_number}</td>
            <td>{r.shipToName}</td>
            <td>{r.sale_date ? formatDateMMDDYYYY(r.sale_date) : "—"}</td>
            <td>{formatDateMMDDYYYY(r.eligible_ship_at)}</td>
            <td><DaysBeforeShipping value={r.daysBeforeShipping} /></td>
            <td><StatusBadge status={r.order_status} /></td>
            <td>{r.primary_street_address ?? "—"}</td>
            <td>{r.city ?? "—"}</td>
            <td>{r.state}</td>
            <td>{r.shipToCountry}</td>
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
