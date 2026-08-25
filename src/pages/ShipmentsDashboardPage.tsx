import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, ApiError } from "../lib/api";
import StatusBadge from "../components/StatusBadge";

type TabKey = "for-shipping" | "shipped" | "tracking" | "removed-cancelled";

const TABS: { key: TabKey; label: string }[] = [
  { key: "for-shipping", label: "For Shipping" },
  { key: "shipped", label: "Shipped" },
  { key: "tracking", label: "Tracking" },
  { key: "removed-cancelled", label: "Removed/Cancelled" },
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
  category: "SMART" | "LEGACY" | null;
}

// Group filter: "General" means orders imported before category tracking
// existed (orders.category IS NULL) — see CLAUDE.md's Milestone 4.5 note on
// why category can't be inferred after the fact. Status filter is
// deliberately limited to exactly the 3 values the user asked for (not the
// full normalized-status enum, which also includes IN_TRANSIT,
// OUT_FOR_DELIVERY, RETURN_TO_SENDER, DELIVERY_EXCEPTION, CANCELED).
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
// actually has — Removed/Cancelled and For Shipping rows have no tracking
// number field at all (no shipment yet), so the search there is
// effectively Order-Number-only, which is correct for those tabs.
function matchesSearch(
  row: { orderNumber?: string | null; trackingNumber?: string | null },
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (row.orderNumber ?? "").toLowerCase().includes(q) || (row.trackingNumber ?? "").toLowerCase().includes(q);
}

// Group/Status dropdowns plus a free-text search underneath them (per
// explicit user request — "sube los filtros para que coloques debajo...
// un buscador"), shared unchanged between the staff/worker Shipments
// Dashboard and its Smart Access mirror.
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
        placeholder="Search by Order Number or Tracking Number…"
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

type SyncFlag = "NEW" | "UPDATED" | null;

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
  invoice_sent: "YES" | "NO" | null;
  sync_flag: SyncFlag;
}

// Deliberately just 3 fields — "Tracking" is the simplified view; the full
// detail (address, carrier, remarks, etc.) lives in the Shipped tab.
interface TrackingRow {
  shipmentId: string;
  orderNumber: string;
  category: "SMART" | "LEGACY" | null;
  trackingReference: string | null;
  status: string;
  sync_flag: SyncFlag;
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
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const [lastSyncDetail, setLastSyncDetail] = useState<string | null>(null);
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

  // Mirrors the backend's own eligibility check for POST /shipping-batches
  // (order_status = READY_TO_SHIP with a category, not already reserved) —
  // computed from data already on the page rather than a new endpoint, so
  // staff can see up front whether there's anything to batch instead of
  // discovering it only after clicking and getting the "no eligible
  // orders" error (a recurring point of confusion — see CLAUDE.md).
  const eligibleForBatchCount = (forShipping ?? []).filter((r) => r.order_status === "READY_TO_SHIP" && r.category != null).length;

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
      api.get<{ lastRunAt: string | null; lastDetail: string | null }>("/shipments-dashboard/sync-status"),
    ])
      .then(([fs, sh, tr, rc, sync]) => {
        setForShipping(fs.orders);
        setTodayDateKey(fs.todayDateKey);
        setForShippingTotal(fs.total);
        setShipped(sh);
        setTracking(tr);
        setRemovedCancelled(rc);
        setLastSyncAt(sync.lastRunAt);
        setLastSyncDetail(sync.lastDetail);
      })
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
  }, []);

  // Individual downloads, one <a download> click per report file, staggered
  // slightly — per explicit user preference for separate files over a ZIP.
  // Note: some browsers show a one-time "this site wants to download
  // multiple files" prompt on the 2nd+ file; clicking Allow lets every file
  // after that come through normally for this site.
  function downloadReportsIndividually(batchId: string, reports: { id: string; template_key: string }[], businessDate: string) {
    reports.forEach((report, i) => {
      setTimeout(() => {
        const a = document.createElement("a");
        a.href = `/api/v1/shipping-batches/${batchId}/reports/${report.id}/download`;
        a.download = `${report.template_key}_${businessDate}.xlsx`;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }, i * 250);
    });
  }

  async function handleGenerateAndDownload() {
    setGenerating(true);
    setGenerateError(null);
    setGenerateNotice(null);
    try {
      const batch = await api.post<{ id: string; reused?: boolean; reusedMessage?: string }>("/shipping-batches", {});
      const detail = await api.get<{ business_date: string; batch_number: string; reports: { id: string; template_key: string }[] }>(
        `/shipping-batches/${batch.id}`,
      );
      if (detail.reports.length === 0) {
        setGenerateNotice("No report files were generated — there may be nothing eligible to ship right now.");
      } else {
        downloadReportsIndividually(batch.id, detail.reports, detail.business_date);
        setGenerateNotice(
          batch.reused
            ? (batch.reusedMessage ?? "This report was generated previously — it doesn't include new orders.")
            : `Downloading ${detail.reports.length} report file(s), dated ${detail.business_date}. If your browser asks to allow multiple downloads, choose Allow.`,
        );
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
      const shippable = (filteredForShipping ?? []).filter((r) => r.order_status !== "ON_HOLD");
      if (shippable.length === 0) return prev;
      const allSelected = shippable.every((r) => prev.has(r.id));
      return allSelected ? new Set() : new Set(shippable.map((r) => r.id));
    });
  }

  // "Ship Today's Orders" acts on whatever is checked — appears only once
  // at least one row is selected, replacing the old always-visible button
  // (which used to auto-pick "due today" rows independent of selection).
  async function handleShipSelected() {
    if (selectedIds.size === 0) return;
    setMarking(true);
    setMarkError(null);
    try {
      await api.post("/orders/mark-shipped", { orderIds: [...selectedIds] });
      setSelectedIds(new Set());
      load();
    } catch (err) {
      setMarkError(err instanceof ApiError ? err.message : "Could not mark the selected orders as shipped.");
    } finally {
      setMarking(false);
    }
  }

  const SYNC_TABS: TabKey[] = ["for-shipping", "shipped", "tracking"];

  // Pulls fresh data directly from EasyPost on demand — a manual backstop
  // for staff who don't want to wait on the webhook or the periodic
  // reconciliation Cron. Resyncs shipments already being tracked and
  // actively searches for labels bought outside this app (see
  // worker/routes/shipmentsDashboard.ts POST /sync-now). The summary
  // reports what was CHECKED, not just what changed, so a "nothing
  // changed" result still proves the sync actually ran.
  async function handleSyncNow() {
    setSyncing(true);
    setSyncError(null);
    setSyncNotice(null);
    try {
      const res = await api.post<{
        newCount: number;
        updatedCount: number;
        checkedTracked: number;
        checkedRecent: number;
        listError?: string;
        pageLimitReached?: boolean;
      }>("/shipments-dashboard/sync-now", {});
      setSyncNotice(
        `Checked ${res.checkedTracked} tracked shipment(s) + ${res.checkedRecent} recent EasyPost label(s) — ${res.newCount} new, ${res.updatedCount} updated.` +
          (res.pageLimitReached ? " Stopped after checking the 1,000 most recent EasyPost labels — some orders may still be further back." : ""),
      );
      if (res.listError) setSyncError(`Resynced known shipments, but couldn't search for new labels: ${res.listError}`);
      load();
    } catch (err) {
      setSyncError(err instanceof ApiError ? err.message : "Could not sync with EasyPost.");
    } finally {
      setSyncing(false);
    }
  }

  // Shipped-only counterpart: only re-checks shipments already shown
  // there (no active search — Shipped has nothing unlinked left to find).
  async function handleRefreshTracking() {
    setSyncing(true);
    setSyncError(null);
    setSyncNotice(null);
    try {
      const res = await api.post<{
        updatedCount: number;
        checkedTracked: number;
        checkedRecent: number;
        listError?: string;
        pageLimitReached?: boolean;
      }>("/shipments-dashboard/refresh-tracking", {});
      setSyncNotice(
        `Checked ${res.checkedTracked} tracked shipment(s) + ${res.checkedRecent} recent EasyPost label(s) — ${res.updatedCount} updated.` +
          (res.pageLimitReached ? " Stopped after checking the 1,000 most recent EasyPost labels — some orders may still be further back." : ""),
      );
      if (res.listError) setSyncError(`Resynced known shipments, but couldn't search for a label match: ${res.listError}`);
      load();
    } catch (err) {
      setSyncError(err instanceof ApiError ? err.message : "Could not refresh tracking with EasyPost.");
    } finally {
      setSyncing(false);
    }
  }

  return (
    <div className="stack page-fill">
      <div className="page-header">
        <div>
          <h1>Shipments Dashboard</h1>
          <p className="ui-label">
            A live view of orders across the shipping lifecycle
            {todayDateKey && ` · Date Today: ${todayDateKey}`}
            {forShippingTotal !== null && ` · Total: ${forShippingTotal}`}
            {SYNC_TABS.includes(activeTab) && lastSyncAt && (
              <>
                {" · Last synced: "}
                <span title={lastSyncDetail ?? undefined}>{new Date(lastSyncAt).toLocaleString()}</span>
              </>
            )}
          </p>
        </div>
        <div className="row">
          {activeTab === "shipped" && (
            <button type="button" className="btn" onClick={handleRefreshTracking} disabled={syncing}>
              {syncing ? "Refreshing…" : "Refresh tracking"}
            </button>
          )}
          {activeTab === "tracking" && (
            <button type="button" className="btn" onClick={handleSyncNow} disabled={syncing}>
              {syncing ? "Syncing…" : "Sync now"}
            </button>
          )}
          {activeTab === "shipped" && (
            <>
              <span className="ui-label" title="Orders with status 'Awaiting Shipment' that aren't already reserved in a batch">
                {eligibleForBatchCount} order(s) ready to batch
              </span>
              <button type="button" className="btn btn-primary" onClick={handleGenerateAndDownload} disabled={generating}>
                {generating ? "Generating…" : "Generate & download reports"}
              </button>
            </>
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

      {activeTab === "for-shipping" && (
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div className="row">
            {selectedIds.size > 0 && (
              <>
                <span className="ui-label">{selectedIds.size} order(s) selected</span>
                {markError && <span style={{ color: "var(--color-danger)", fontSize: "0.85rem" }}>{markError}</span>}
              </>
            )}
          </div>
          <div className="row">
            {selectedIds.size > 0 && (
              <button type="button" className="btn btn-primary" onClick={handleShipSelected} disabled={marking}>
                {marking ? "Shipping…" : "Ship Today's Orders"}
              </button>
            )}
            <button type="button" className="btn" onClick={handleSyncNow} disabled={syncing}>
              {syncing ? "Syncing…" : "Sync now"}
            </button>
          </div>
        </div>
      )}

      {SYNC_TABS.includes(activeTab) && syncError && <div className="banner banner-error">{syncError}</div>}
      {SYNC_TABS.includes(activeTab) && syncNotice && <div className="banner banner-success">{syncNotice}</div>}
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
                rows={filteredForShipping}
                selectedIds={selectedIds}
                onToggle={toggleSelected}
                onToggleAll={toggleSelectAll}
                onStatusChanged={load}
              />
            )}
            {activeTab === "shipped" && <ShippedTable rows={filteredShipped} onChanged={load} />}
            {activeTab === "tracking" && <TrackingTable rows={filteredTracking} onChanged={load} />}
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

/**
 * Manual Yes/No invoice-sent marker — replaces the old honest "—"
 * placeholder. Still no real billing/invoice system (Milestone 7 isn't
 * built), so this is just a staff-set flag, not a computed value. A blank
 * "—" option is kept so an order nobody has reviewed yet isn't forced
 * into a false "No" the moment this shipped.
 */
function EditableInvoiceStatus({ orderId, value }: { orderId: string; value: "YES" | "NO" | null }) {
  const [current, setCurrent] = useState(value ?? "");
  const [saving, setSaving] = useState(false);

  async function save(next: "YES" | "NO" | "") {
    const nextValue = next === "" ? null : next;
    setCurrent(next);
    setSaving(true);
    try {
      await api.patch(`/orders/${orderId}/invoice`, { invoice_sent: nextValue });
    } finally {
      setSaving(false);
    }
  }

  return (
    <select
      value={current}
      disabled={saving}
      onChange={(e) => save(e.target.value as "YES" | "NO" | "")}
      style={{ padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
    >
      <option value="">—</option>
      <option value="YES">Yes</option>
      <option value="NO">No</option>
    </select>
  );
}

// "Hold" / "Awaiting Shipment" — the terminology the user's own reference
// spreadsheet uses; the app's internal ON_HOLD/READY_TO_SHIP/BATCHED enum
// names never appear in this tab. BATCHED collapses into "Awaiting
// Shipment" for display, but its dropdown stays disabled since it's
// already reserved in a shipping batch.
//
// Manual status control, only in For Shipping per explicit instruction —
// every other tab's status is read-only, changing only as a side effect of
// actions taken here or of an EasyPost update. Releasing from Hold just
// needs a reason (backend sets eligible_ship_at to now and flips the
// status immediately); re-applying Hold additionally needs a new release
// date, since otherwise the midnight job would just release it again on
// its next tick.
function ForShippingStatusCell({ order, onChanged }: { order: ForShippingRow; onChanged: () => void }) {
  const [pendingStatus, setPendingStatus] = useState<"ON_HOLD" | "READY_TO_SHIP" | null>(null);
  const [reason, setReason] = useState("");
  const [releaseDate, setReleaseDate] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isBatched = order.order_status === "BATCHED";
  const currentValue: "ON_HOLD" | "READY_TO_SHIP" = order.order_status === "ON_HOLD" ? "ON_HOLD" : "READY_TO_SHIP";

  function startChange(next: "ON_HOLD" | "READY_TO_SHIP") {
    if (next === currentValue) return;
    setPendingStatus(next);
    setReason("");
    setReleaseDate("");
    setError(null);
  }

  async function confirm() {
    if (!pendingStatus || !reason.trim() || (pendingStatus === "ON_HOLD" && !releaseDate)) return;
    setSaving(true);
    setError(null);
    try {
      await api.patch(`/orders/${order.id}/status`, {
        status: pendingStatus,
        reason: reason.trim(),
        ...(pendingStatus === "ON_HOLD" ? { release_date: releaseDate } : {}),
      });
      setPendingStatus(null);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not update the status.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="stack" style={{ gap: "0.35rem" }}>
      <select
        value={currentValue}
        disabled={isBatched}
        title={isBatched ? "Already reserved in a shipping batch — void the batch first to change its status." : undefined}
        onChange={(e) => startChange(e.target.value as "ON_HOLD" | "READY_TO_SHIP")}
        style={{ padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
      >
        <option value="ON_HOLD">Hold</option>
        <option value="READY_TO_SHIP">Awaiting Shipment</option>
      </select>
      {pendingStatus && (
        <div
          className="stack"
          style={{ gap: "0.25rem", padding: "0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", minWidth: "14rem" }}
        >
          <input
            autoFocus
            placeholder="Reason (required)"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            style={{ padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
          />
          {pendingStatus === "ON_HOLD" && (
            <input
              type="date"
              value={releaseDate}
              onChange={(e) => setReleaseDate(e.target.value)}
              style={{ padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
            />
          )}
          {error && <div style={{ color: "var(--color-danger)", fontSize: "0.8rem" }}>{error}</div>}
          <div className="row" style={{ gap: "0.35rem" }}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={saving || !reason.trim() || (pendingStatus === "ON_HOLD" && !releaseDate)}
              onClick={confirm}
            >
              {saving ? "Saving…" : "Confirm"}
            </button>
            <button type="button" className="btn" onClick={() => setPendingStatus(null)} disabled={saving}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function ForShippingTable({
  rows,
  selectedIds,
  onToggle,
  onToggleAll,
  onStatusChanged,
}: {
  rows: ForShippingRow[] | null;
  selectedIds: Set<string>;
  onToggle: (id: string) => void;
  onToggleAll: () => void;
  onStatusChanged: () => void;
}) {
  if (!rows) return <Loading />;
  if (rows.length === 0) return <div className="empty-state">No orders waiting to ship.</div>;
  const shippable = rows.filter((r) => r.order_status !== "ON_HOLD");
  const allSelected = shippable.length > 0 && shippable.every((r) => selectedIds.has(r.id));
  return (
    <div className="stack" style={{ padding: "0.75rem 0 0" }}>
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
                <td><ForShippingStatusCell order={r} onChanged={onStatusChanged} /></td>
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

// Persistent, dismissible "New"/"Updated" badge left by the manual "Sync
// now" action — stays until a staff member clicks it away (not a toast
// that disappears on its own), so anyone looking at the dashboard later,
// not just whoever clicked Sync, can see what changed.
function SyncFlagBadge({ shipmentId, flag, onDismissed }: { shipmentId: string; flag: "NEW" | "UPDATED"; onDismissed: () => void }) {
  const [dismissing, setDismissing] = useState(false);

  async function dismiss() {
    setDismissing(true);
    try {
      await api.post(`/shipments/${shipmentId}/dismiss-sync-flag`, {});
      onDismissed();
    } finally {
      setDismissing(false);
    }
  }

  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "0.3rem",
        padding: "0.1rem 0.45rem",
        borderRadius: "999px",
        fontSize: "0.7rem",
        fontWeight: 600,
        color: "white",
        background: flag === "NEW" ? "var(--color-success)" : "var(--color-accent)",
        marginRight: "0.4rem",
      }}
    >
      {flag === "NEW" ? "New" : "Updated"}
      <button
        type="button"
        onClick={dismiss}
        disabled={dismissing}
        aria-label="Dismiss"
        style={{ background: "none", border: "none", color: "white", cursor: "pointer", padding: 0, fontSize: "0.8rem", lineHeight: 1 }}
      >
        ×
      </button>
    </span>
  );
}

function ShippedTable({ rows, onChanged }: { rows: ShippedRow[] | null; onChanged: () => void }) {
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
      const res = await api.patch<{ easypostRegistered: boolean; easypostError: string | null; syncedCombinedCount: number }>(
        `/shipments/${shipmentId}/tracking-number`,
        { tracking_number: trackingInput.trim(), carrier: carrierInput.trim() || undefined },
      );
      setEditingOrderId(null);
      setTrackingInput("");
      setCarrierInput("");
      const notes: string[] = [];
      if (!res.easypostRegistered) {
        notes.push("Tracking number saved, but EasyPost couldn't register it — status won't update automatically for this shipment.");
      }
      if (res.syncedCombinedCount > 0) {
        notes.push(`Also applied to ${res.syncedCombinedCount} combined order(s) shipping in the same package.`);
      }
      setRowWarning(notes.length > 0 ? notes.join(" ") : null);
      onChanged();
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
              <td>
                {r.sync_flag && <SyncFlagBadge shipmentId={r.shipmentId} flag={r.sync_flag} onDismissed={onChanged} />}
                {r.contract_number}
              </td>
              <td>{r.primary_street_address ?? "—"}</td>
              <td>{r.city ?? "—"}</td>
              <td>{r.state}</td>
              <td>{r.shipToCountry}</td>
              <td>{r.shipToName}</td>
              <td><EditableInvoiceStatus orderId={r.orderId} value={r.invoice_sent} /></td>
              <td>{r.combinedIndividual}</td>
              <td><EditableRemarks orderId={r.orderId} value={r.special_comments} /></td>
              <td>{r.carrier ?? "—"}</td>
              <td>
                {editingOrderId === r.orderId ? (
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
                    <button type="button" className="btn btn-primary" disabled={saving || !trackingInput.trim()} onClick={() => submitTrackingNumber(r.shipmentId)}>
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
                    title={r.tracking_number ? "Click to edit the tracking number" : undefined}
                    onClick={() => {
                      setEditingOrderId(r.orderId);
                      setTrackingInput(r.tracking_number ?? "");
                      setCarrierInput(r.carrier ?? "");
                      setRowError(null);
                    }}
                  >
                    {r.tracking_number ?? "Add tracking number"}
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

function TrackingTable({ rows, onChanged }: { rows: TrackingRow[] | null; onChanged: () => void }) {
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
          <tr key={r.shipmentId}>
            <td>
              {r.sync_flag && <SyncFlagBadge shipmentId={r.shipmentId} flag={r.sync_flag} onDismissed={onChanged} />}
              {r.orderNumber}
            </td>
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
