import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, ApiError } from "../lib/api";
import StatusBadge from "../components/StatusBadge";
import SplitShipmentLegend from "../components/SplitShipmentLegend";
import { forShippingDisplayStatus } from "../lib/forShippingStatus";
import DaysBeforeShipping from "../components/DaysBeforeShipping";
import DeleteOrderButton from "../components/DeleteOrderButton";
import RestoreOrderButton from "../components/RestoreOrderButton";
import GenerateReportsPreviewModal from "../components/GenerateReportsPreviewModal";
import { PRIMARY_STATES, type PrimaryState } from "../lib/primaryStates";
import { formatDateMMDDYYYY } from "../lib/dateFormat";
import { ExpandIcon } from "../components/icons";

type TabKey = "for-shipping" | "shipped" | "removed-cancelled";

const TABS: { key: TabKey; label: string }[] = [
  { key: "for-shipping", label: "For Shipping" },
  { key: "shipped", label: "Shipped" },
  { key: "removed-cancelled", label: "Removed/Cancelled" },
];

// Common address/contact fields mirrored on every tab, matching the
// user's own internal tracking workbook columns.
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

// Group filter: "General" means orders imported before category tracking
// existed (orders.category IS NULL) — see CLAUDE.md's Milestone 4.5 note on
// why category can't be inferred after the fact. Status filter is
// deliberately limited to exactly the 3 values the user asked for (not the
// full normalized-status enum, which also includes IN_TRANSIT,
// OUT_FOR_DELIVERY, RETURN_TO_SENDER, DELIVERY_EXCEPTION, CANCELED).
type GroupFilter = "ALL" | "SMART" | "LEGACY" | "GENERAL";
type StatusFilter = "ALL" | "PRE_TRANSIT" | "DELIVERED" | "UNKNOWN";
// Same 7 primary states + "Others" grouping as the Dashboard's By-state
// chart (src/lib/primaryStates.ts) — kept as one shared definition so the
// two can't silently drift apart.
type StateFilter = "ALL" | PrimaryState | "OTHERS";

// Group/State/Status/Search used to be matched client-side here (see
// worker/routes/shipmentsDashboard.ts's DashboardFilters note for why that
// broke silently at real data scale) — filtering now happens server-side,
// so the page just sends the current selections as query params and
// renders whatever comes back.

// Group/Status dropdowns plus a free-text search underneath them (per
// explicit user request — "sube los filtros para que coloques debajo...
// un buscador"), shared unchanged between the staff/worker Shipments
// Dashboard and its Smart Access mirror.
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

/** Shown only when the active tab's own search came back empty but the term matches a real order living on a different tab — see the effect that computes `result`. */
function LocateHint({ activeTab, searchTerm, result }: { activeTab: TabKey; searchTerm: string; result: { forShipping: boolean; shipped: boolean; removedCancelled: boolean } }) {
  const otherTabs = (Object.keys(TAB_LABELS) as TabKey[]).filter((key) => key !== activeTab && result[key === "for-shipping" ? "forShipping" : key === "shipped" ? "shipped" : "removedCancelled"]);
  if (otherTabs.length === 0) return null;
  return (
    <div className="banner banner-warning">
      No match for "{searchTerm}" in {TAB_LABELS[activeTab]} — found in:{" "}
      {otherTabs.map((key, i) => (
        <span key={key}>
          {i > 0 && ", "}
          <Link to={`/shipments-dashboard?tab=${key}`} style={{ fontWeight: 600 }}>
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

// 2026-09-21: whether a row is still genuinely blocked from shipping —
// i.e. inside a real, not-yet-due wait. Previously every "can this be
// selected/shipped" check here used the row's raw order_status === "ON_HOLD"
// directly, which stayed true forever for a HISTORICAL_BACKFILL order (the
// midnight release Cron only ever auto-releases OPERATIONAL orders — see
// holdRelease.ts) even once its real Expected Ship Date had arrived or
// passed. Those rows already display "Awaiting Shipment" (forShippingDisplayStatus
// only shows "Hold" once daysBeforeShipping < 0, i.e. strictly overdue) —
// so a day-0-or-later ON_HOLD row looked selectable but had its checkbox
// disabled, the exact bug a user hit and had to work around by manually
// cycling the status dropdown. `daysBeforeShipping <= 0` means the release
// date has arrived or passed, at which point nothing legally blocks
// shipping it even if its own order_status hasn't (and, for a backfilled
// order, never will) catch up on its own.
function isBlockedByHold(order: Pick<ForShippingRow, "order_status" | "daysBeforeShipping">): boolean {
  return order.order_status === "ON_HOLD" && order.daysBeforeShipping > 0;
}

// 2026-09-22: a *bulk* selection (select-all, Select Today's Orders) must
// never sweep in a Hold-badged row — real production had, at one point,
// literally zero non-Hold rows left to select, which meant clicking
// select-all (still `!isBlockedByHold` only, at the time) selected 10
// deeply-overdue preserved historical holds in one click. Individual,
// deliberate per-row selection of a Hold row stays possible (its checkbox
// is only ever disabled by isBlockedByHold, unchanged) — this only tightens
// the two *bulk* shortcuts.
function isBulkSelectable(order: ForShippingRow): boolean {
  return !isBlockedByHold(order) && forShippingDisplayStatus(order) !== "Hold";
}

interface ForShippingResponse {
  todayDateKey: string;
  total: number;
  // Always the true, unfiltered eligible-to-batch count (a separate count
  // query server-side) — never shifts just because a display filter is
  // active, unlike `orders`/`total` above which do reflect the filter.
  readyToBatchCount: number;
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
  // The real Odoo invoice number this order resolved to on the Invoices
  // page's own "Matched Order" column — null until a real invoice has
  // been matched (Odoo sync + confirm, or a manual match). Read-only here
  // by design: correcting a match happens on the Invoices page itself, so
  // there's only ever one place that can set it.
  invoiceNumber: string | null;
  sync_flag: SyncFlag;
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
  // True only for the "Cancel" button's soft-cancelled source — a plain
  // CANCELED status or a RETURN_TO_SENDER shipment has no clean "restore"
  // semantic and never gets this.
  canRestore: boolean;
}

export default function ShipmentsDashboardPage() {
  // Tab switching now lives entirely in the sidebar dropdown
  // (SidebarNavGroup.tsx) — this page just reads whichever `?tab=` it was
  // linked with, defaulting to For Shipping when absent (also what the
  // sidebar's own "Shipments" parent link points at with no `?tab=`).
  const [params] = useSearchParams();
  const requestedTab = params.get("tab") as TabKey | null;
  const activeTab: TabKey = TABS.some((t) => t.key === requestedTab) ? (requestedTab as TabKey) : "for-shipping";

  const [forShipping, setForShipping] = useState<ForShippingRow[] | null>(null);
  const [todayDateKey, setTodayDateKey] = useState<string | null>(null);
  const [forShippingTotal, setForShippingTotal] = useState<number | null>(null);
  const [shipped, setShipped] = useState<ShippedRow[] | null>(null);
  const [removedCancelled, setRemovedCancelled] = useState<RemovedCancelledRow[] | null>(null);
  const [error, setError] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [generateNotice, setGenerateNotice] = useState<string | null>(null);
  // 2026-09-23: real report files no longer auto-download themselves — see
  // downloadReady's own doc comment where it's set, below.
  const [downloadReady, setDownloadReady] = useState<{
    zipUrl: string;
    zipFilename: string;
    files: { key: string; label: string; url: string; filename: string }[];
  } | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const [lastSyncDetail, setLastSyncDetail] = useState<string | null>(null);
  const [groupFilter, setGroupFilter] = useState<GroupFilter>("ALL");
  const [stateFilter, setStateFilter] = useState<StateFilter>("ALL");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [readyToBatchCount, setReadyToBatchCount] = useState(0);
  const [locateResult, setLocateResult] = useState<{ forShipping: boolean; shipped: boolean; removedCancelled: boolean } | null>(null);

  // Group/State/Status/Search used to be applied client-side against
  // whatever the initial, unfiltered fetch happened to contain. That broke
  // silently once the Masterlist Backfill pushed total shipments past the
  // backend's own LIST_LIMIT (500): a filter could only ever search inside
  // the 500 most-recently-processed rows that actually reached the browser,
  // not the true full set (confirmed 2026-08-27 — a real "31 in the By-state
  // chart, 1 in the Shipped filter" report, root-caused to exactly this).
  // Filters now travel to the backend as query params and the 3 endpoints
  // apply them in SQL before their own LIMIT, so LIST_LIMIT only ever
  // truncates *within* an already-correct, fully-filtered result — the
  // state variables below are already filtered, no client-side re-filter
  // step needed (kept the old names to avoid touching every call site).
  const filteredForShipping = forShipping;
  const filteredShipped = shipped;
  const filteredRemovedCancelled = removedCancelled;

  // Drives the "no orders ready to select today" legend below — computed
  // the same way selectTodaysOrders itself decides what to select, so the
  // message can never disagree with what clicking the button would do.
  const todaysEligibleCount = (filteredForShipping ?? []).filter(
    (r) => isBulkSelectable(r) && r.daysBeforeShipping <= 0,
  ).length;

  // Search is debounced so typing doesn't fire a request per keystroke;
  // Group/State/Status refetch immediately on change (a single select
  // isn't rapid-fire the way typing is).
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchQuery.trim()), 300);
    return () => clearTimeout(t);
  }, [searchQuery]);

  function load() {
    setError(false);
    const common = new URLSearchParams();
    if (groupFilter !== "ALL") common.set("group", groupFilter);
    if (stateFilter !== "ALL") common.set("state", stateFilter);
    if (debouncedSearch) common.set("search", debouncedSearch);
    const shippedParams = new URLSearchParams(common);
    if (statusFilter !== "ALL") shippedParams.set("status", statusFilter);

    // Only the tab actually on screen is fetched. This page used to load
    // all three on every visit, every filter change and every (debounced)
    // search keystroke — measured at roughly 40,000 D1 rows_read per
    // interaction against real production data, which is what exhausted
    // the account's 5,000,000/day free-tier budget and started failing
    // every read-incurring query app-wide (see migration 0014).
    //
    // For Shipping is always fetched even when another tab is active: it's
    // the cheap one (~1,248 rows read, fully indexed) and the page header's
    // "Total" / "N ready to batch" read from its payload on every tab.
    Promise.all([
      api.get<ForShippingResponse>(`/shipments-dashboard/for-shipping?${common}`),
      activeTab === "shipped" ? api.get<ShippedRow[]>(`/shipments-dashboard/shipped?${shippedParams}`) : Promise.resolve(null),
      activeTab === "removed-cancelled"
        ? api.get<RemovedCancelledRow[]>(`/shipments-dashboard/removed-cancelled?${common}`)
        : Promise.resolve(null),
      api.get<{ lastRunAt: string | null; lastDetail: string | null }>("/shipments-dashboard/sync-status"),
    ])
      .then(([fs, sh, rc, sync]) => {
        setForShipping(fs.orders);
        setTodayDateKey(fs.todayDateKey);
        setForShippingTotal(fs.total);
        setReadyToBatchCount(fs.readyToBatchCount);
        if (sh) setShipped(sh);
        if (rc) setRemovedCancelled(rc);
        setLastSyncAt(sync.lastRunAt);
        setLastSyncDetail(sync.lastDetail);
      })
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, groupFilter, stateFilter, statusFilter, debouncedSearch]);

  // Real gap reported 2026-09-07: search is scoped to whichever tab is on
  // screen — a term matching a real order sitting in a *different* tab
  // (e.g. an already-Shipped order searched from For Shipping) correctly
  // comes back empty here, which reads as "the order doesn't exist" even
  // though it does. Only fires when the active tab's own search already
  // came back empty, so this never doubles the normal per-keystroke load.
  useEffect(() => {
    setLocateResult(null);
    if (!debouncedSearch) return;
    const currentRows = activeTab === "for-shipping" ? forShipping : activeTab === "shipped" ? shipped : removedCancelled;
    if (currentRows === null || currentRows.length > 0) return;
    let cancelled = false;
    api
      .get<{ forShipping: boolean; shipped: boolean; removedCancelled: boolean }>(`/shipments-dashboard/locate?q=${encodeURIComponent(debouncedSearch)}`)
      .then((res) => {
        if (!cancelled) setLocateResult(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeTab, debouncedSearch, forShipping, shipped, removedCancelled]);

  // The actual generate call, now optionally scoped to a staff-approved
  // subset of the eligible orders (the preview/deselect flow below). Only
  // closes the preview modal on success — a failed approved-generate leaves
  // it open with the error visible so the user doesn't have to re-pick
  // their selection from scratch.
  //
  // 2026-09-23: no longer auto-fires the file downloads itself. A prior
  // version looped `<a download>` clicks with a short setTimeout stagger —
  // confirmed live in the Browser pane that Chrome's real "automatic
  // multiple downloads" protection let the *first* file through and
  // silently dropped the rest, even though the server generated and served
  // every one correctly. No client-side trick reliably works around that;
  // only a real, separate user click per download can. So this now just
  // stores what's ready (see downloadReady) and renders real buttons —
  // one ZIP (a single download, so it can never be blocked) plus one real
  // button per file.
  async function runGenerate(approvedOrderIds?: string[]) {
    setGenerating(true);
    setGenerateError(null);
    setGenerateNotice(null);
    setDownloadReady(null);
    try {
      const batch = await api.post<{ id: string; reused?: boolean; reusedMessage?: string; skippedNoLongerEligibleCount?: number }>(
        "/shipping-batches",
        approvedOrderIds ? { approved_order_ids: approvedOrderIds } : {},
      );
      const detail = await api.get<{ business_date: string; batch_number: string; reports: { id: string; template_key: string }[] }>(
        `/shipping-batches/${batch.id}`,
      );
      if (detail.reports.length === 0) {
        setGenerateNotice("No report files were generated — there may be nothing eligible to ship right now.");
      } else {
        const skippedNote =
          batch.skippedNoLongerEligibleCount && batch.skippedNoLongerEligibleCount > 0
            ? ` ${batch.skippedNoLongerEligibleCount} approved order(s) were no longer eligible and were skipped.`
            : "";
        setGenerateNotice(
          batch.reused
            ? (batch.reusedMessage ?? "This report was generated previously — it doesn't include new orders.")
            : `${detail.reports.length} report file(s) ready, dated ${detail.business_date}.${skippedNote}`,
        );
        setDownloadReady({
          zipUrl: `/api/v1/shipping-batches/${batch.id}/reports/download-all`,
          zipFilename: `${detail.batch_number}.zip`,
          files: detail.reports.map((r) => ({
            key: r.id,
            label: r.template_key,
            url: `/api/v1/shipping-batches/${batch.id}/reports/${r.id}/download`,
            filename: `${r.template_key}_${detail.business_date}.xls`,
          })),
        });
      }
      setPreviewOpen(false);
      load();
    } catch (err) {
      setGenerateError(err instanceof ApiError ? err.message : "Could not generate the reports.");
    } finally {
      setGenerating(false);
    }
  }

  // Fresh, on-the-fly download of the 4 report files for orders actually
  // marked shipped today (a shipment row created on/after Central midnight
  // today), streamed straight from the server — no batch, no order-status
  // change. This is what "Generate & download reports" does when there are
  // no unbatched READY_TO_SHIP orders to batch, which is the normal case:
  // staff ship almost everything via bulk "mark as shipped", which never
  // goes through the batch pipeline. Before this, that path re-served the
  // most recent old batch, whose report files were orphaned in a previous
  // R2 bucket and 404'd ("Failed - No file" on every one), and were dated
  // weeks ago rather than today.
  async function downloadTodaysShipmentReports() {
    setGenerating(true);
    setGenerateError(null);
    setGenerateNotice(null);
    setDownloadReady(null);
    try {
      // Logs this download into Report History (one row per business date,
      // updated in place on a repeat click the same day) before actually
      // fetching the files — added 2026-09-15, since this whole path used
      // to be a pure read with no DB/R2 writes at all, silently leaving
      // Report History stale once it became the button's common case. Also
      // what makes the ZIP link below work — persist is what actually
      // writes real R2 objects for this batch (worker/routes/
      // shippingBatches.ts's download-all endpoint reads those, not the
      // pure-read /todays-report/:templateKey generator).
      const persisted = await api.post<{ batchId: string; businessDate: string; totalOrders: number }>(
        "/shipping-batches/todays-report/persist",
        {},
      );

      const manifest = await api.get<{
        businessDate: string;
        totalOrders: number;
        skippedUncategorizedCount: number;
        files: { templateKey: string; rowCount: number }[];
      }>("/shipping-batches/todays-report");

      const skippedNote =
        manifest.skippedUncategorizedCount > 0
          ? ` ${manifest.skippedUncategorizedCount} order(s) without a Smart/Legacy category were left out.`
          : "";
      setGenerateNotice(
        `4 report file(s) ready for ${manifest.totalOrders} order(s) marked shipped today (${manifest.businessDate}).${skippedNote}`,
      );
      setDownloadReady({
        zipUrl: `/api/v1/shipping-batches/${persisted.batchId}/reports/download-all`,
        zipFilename: `TodaysShipped_${manifest.businessDate}.zip`,
        files: manifest.files.map((f) => ({
          key: f.templateKey,
          label: f.templateKey,
          url: `/api/v1/shipping-batches/todays-report/${f.templateKey}`,
          filename: `${f.templateKey}_${manifest.businessDate}.xls`,
        })),
      });
      load();
    } catch (err) {
      setGenerateError(err instanceof ApiError ? err.message : "Could not generate today's shipment reports.");
    } finally {
      setGenerating(false);
    }
  }

  // "Generate & download reports" always covers what was actually shipped
  // today — this used to skip that entirely whenever any unbatched
  // READY_TO_SHIP order existed (opening the reservation preview instead),
  // which silently left Report History with no entry for a real day's
  // shipping the moment even one stray ready-to-batch order was sitting
  // around (2026-09-23 real report: 55 orders shipped, 1 unrelated order
  // ready to batch, zero Report History rows for the day). The two are
  // independent concerns now — reserving ready-to-batch orders into a
  // future batch is its own explicit action, see handleReserveReadyToBatch.
  async function handleGenerateAndDownload() {
    await downloadTodaysShipmentReports();
  }

  // Separate, explicit action for the rarer case of real unbatched
  // READY_TO_SHIP orders (not yet physically shipped) that need reserving
  // into a batch report ahead of time — opens the same review-and-deselect
  // step as before, just no longer gates what the main button above does.
  function handleReserveReadyToBatch() {
    setGenerateError(null);
    setGenerateNotice(null);
    setPreviewOpen(true);
  }

  function toggleSelected(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // Still-genuinely-on-hold rows are shown for visibility but can't be
  // shipped — shipping something still inside a real, not-yet-due wait
  // would violate the state hold period this app enforces. 2026-09-22:
  // also excludes Hold-badged rows now (isBulkSelectable, not just
  // isBlockedByHold) — real production hit a day where literally every
  // non-blocked row left was one of the deeply-overdue preserved
  // historical holds, so this one click alone was enough to bulk-select
  // all of them. A Hold row can still be picked individually by its own
  // checkbox; it just can't be swept in by this shortcut anymore.
  function toggleSelectAll() {
    setSelectedIds((prev) => {
      const shippable = (filteredForShipping ?? []).filter(isBulkSelectable);
      if (shippable.length === 0) return prev;
      const allSelected = shippable.every((r) => prev.has(r.id));
      return allSelected ? new Set() : new Set(shippable.map((r) => r.id));
    });
  }

  // 2026-09-23: revised again per explicit rule change — a real overdue
  // order that's still genuinely "Awaiting Shipment" (never flipped to
  // Hold) should ship as soon as possible, not be excluded just for being
  // overdue rather than exactly due today. So this is back to including
  // every day-<=-0 row — due today AND overdue — but isBulkSelectable
  // still excludes anything Hold-badged (the preserved historical holds,
  // or a deliberately re-held order), which is the one restriction that
  // actually matters: never bulk-sweep a Hold row, regardless of date.
  function selectTodaysOrders() {
    const todays = (filteredForShipping ?? []).filter(
      (r) => isBulkSelectable(r) && r.daysBeforeShipping <= 0,
    );
    setSelectedIds(new Set(todays.map((r) => r.id)));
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

  const SYNC_TABS: TabKey[] = ["shipped"];
  // Only re-checks shipments already shown on the Shipped tab (no active
  // search for brand-new labels among still-pre-shipment orders — that
  // broader search used to live behind "Sync now", removed per explicit
  // instruction; worker/routes/shipmentsDashboard.ts's own /sync-now
  // endpoint is untouched and still callable if that capability is ever
  // needed back).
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
          (res.pageLimitReached ? " Stopped after checking the 10,000 most recent EasyPost labels — some orders may still be further back." : ""),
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
          <h1>Shipments</h1>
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
          {activeTab === "shipped" && (
            <>
              {readyToBatchCount > 0 && (
                <>
                  <span className="ui-label" title="Orders with status 'Awaiting Shipment' that aren't already reserved in a batch">
                    {readyToBatchCount} order(s) ready to batch
                  </span>
                  <button type="button" className="btn" onClick={handleReserveReadyToBatch} disabled={generating}>
                    Reserve into a batch
                  </button>
                </>
              )}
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
        stateFilter={stateFilter}
        onStateFilterChange={setStateFilter}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        showStatusFilter={activeTab === "shipped"}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
      />

      {debouncedSearch && locateResult && <LocateHint activeTab={activeTab} searchTerm={debouncedSearch} result={locateResult} />}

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
            {filteredForShipping && todaysEligibleCount === 0 && (
              <span
                className="ui-label"
                title="No row is currently badged 'Awaiting Shipment' due today or overdue — nothing for this button to select right now."
              >
                No orders ready to select today
              </span>
            )}
            <button
              type="button"
              className="btn"
              onClick={selectTodaysOrders}
              title="Selects Awaiting Shipment rows due today or overdue — never a Hold row."
            >
              Select Today's Orders
            </button>
            {selectedIds.size > 0 && (
              <button type="button" className="btn btn-primary" onClick={handleShipSelected} disabled={marking}>
                {marking ? "Shipping…" : "Ship Today's Orders"}
              </button>
            )}
          </div>
        </div>
      )}

      {SYNC_TABS.includes(activeTab) && syncError && <div className="banner banner-error">{syncError}</div>}
      {SYNC_TABS.includes(activeTab) && syncNotice && <div className="banner banner-success">{syncNotice}</div>}
      {activeTab === "shipped" && generateError && <div className="banner banner-error">{generateError}</div>}
      {activeTab === "shipped" && generateNotice && <div className="banner banner-success">{generateNotice}</div>}
      {activeTab === "shipped" && downloadReady && (
        <div className="banner banner-success row" style={{ flexWrap: "wrap", alignItems: "center" }}>
          <span>Click to download:</span>
          <a className="btn btn-primary" href={downloadReady.zipUrl} download={downloadReady.zipFilename}>
            Download all (ZIP)
          </a>
          {downloadReady.files.map((f) => (
            <a key={f.key} className="btn" href={f.url} download={f.filename}>
              {f.label}
            </a>
          ))}
        </div>
      )}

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
            {activeTab === "removed-cancelled" && <RemovedCancelledTable rows={filteredRemovedCancelled} onChanged={load} />}
          </div>
        </div>
      )}

      {previewOpen && (
        <GenerateReportsPreviewModal
          onClose={() => setPreviewOpen(false)}
          onApprove={(approvedOrderIds) => runGenerate(approvedOrderIds)}
          generating={generating}
          error={generateError}
        />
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

/**
 * "Expected Ship Date" cell on For Shipping — click to open the same
 * inline date + reason + Confirm/Back pattern already used by
 * ForShippingStatusCell and DeleteOrderButton, since the backend requires
 * a reason (an unexplained date change on this field would be hard to
 * make sense of later from the audit log alone).
 */
function EditableExpectedShipDate({ orderId, value, onChanged }: { orderId: string; value: string; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (!date || !reason.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await api.patch(`/orders/${orderId}/eligible-ship-date`, { date, reason: reason.trim() });
      setOpen(false);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not update the expected ship date.");
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        className="btn"
        title="Click to edit the Expected Ship Date"
        onClick={() => {
          setOpen(true);
          setDate(value.slice(0, 10));
          setReason("");
          setError(null);
        }}
      >
        {formatDateMMDDYYYY(value)}
      </button>
    );
  }

  return (
    <div
      className="stack"
      style={{ gap: "0.25rem", padding: "0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", minWidth: "14rem" }}
    >
      <input
        type="date"
        autoFocus
        value={date}
        onChange={(e) => setDate(e.target.value)}
        style={{ padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
      />
      <input
        placeholder="Reason (required)"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        style={{ padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
      />
      {error && <div style={{ color: "var(--color-danger)", fontSize: "0.8rem" }}>{error}</div>}
      <div className="row" style={{ gap: "0.35rem" }}>
        <button type="button" className="btn btn-primary" disabled={saving || !date || !reason.trim()} onClick={confirm}>
          {saving ? "Saving…" : "Confirm"}
        </button>
        <button type="button" className="btn" onClick={() => setOpen(false)} disabled={saving}>
          Back
        </button>
      </div>
    </div>
  );
}

/** Free-text "Remarks" cell — saves on blur/Enter, used across every tab. */
// The single-line input clips anything longer than ~10rem, which is most
// of the way to unreadable once a real remark runs a full sentence or two
// (2026-09-07 explicit report — screenshots showed "Mary Shipped the l…",
// "Imminet- ship book…"). The expand button opens a real textarea, wide
// enough to read the whole thing, positioned as a popover so it doesn't
// disrupt the table's row height for every other (usually short) remark.
function EditableRemarks({ orderId, value }: { orderId: string; value: string | null }) {
  const [text, setText] = useState(value ?? "");
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [expandedText, setExpandedText] = useState(value ?? "");

  async function save(next: string) {
    if (next === (value ?? "")) return;
    setSaving(true);
    try {
      await api.patch(`/orders/${orderId}/remarks`, { special_comments: next });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="row" style={{ position: "relative", gap: "0.25rem", flexWrap: "nowrap" }}>
      <input
        value={text}
        disabled={saving}
        placeholder="Add a note…"
        title={text || undefined}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => save(text)}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
        style={{ width: "10rem", padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
      />
      <button
        type="button"
        className="btn"
        title="View full remarks"
        aria-label="View full remarks"
        style={{ padding: "0.25rem 0.4rem" }}
        onClick={() => {
          setExpandedText(text);
          setExpanded(true);
        }}
      >
        <ExpandIcon />
      </button>
      {expanded && (
        <div
          className="card stack"
          style={{
            position: "absolute",
            top: "100%",
            // Opens toward the left (anchored by its right edge), not the
            // right — Remarks sits near the right side of a wide table, so
            // growing rightward pushed the popover off-screen and needed a
            // horizontal scroll to read (2026-09-08 explicit report).
            // Growing left stays over columns already scrolled into view.
            right: 0,
            zIndex: 20,
            width: "22rem",
            marginTop: "0.25rem",
            background: "var(--color-surface)",
            boxShadow: "0 4px 16px rgba(0,0,0,0.18)",
          }}
        >
          <textarea
            autoFocus
            value={expandedText}
            onChange={(e) => setExpandedText(e.target.value)}
            rows={5}
            style={{ width: "100%", padding: "0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", font: "inherit", resize: "vertical" }}
          />
          <div className="row" style={{ gap: "0.35rem" }}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={saving}
              onClick={async () => {
                setText(expandedText);
                await save(expandedText);
                setExpanded(false);
              }}
            >
              {saving ? "Saving…" : "Save"}
            </button>
            <button type="button" className="btn" onClick={() => setExpanded(false)} disabled={saving}>
              Close
            </button>
          </div>
        </div>
      )}
    </div>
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
function ForShippingStatusCell({
  order,
  onChanged,
  isMenuOpen,
  onToggleMenu,
  onCloseMenu,
}: {
  order: ForShippingRow;
  onChanged: () => void;
  isMenuOpen: boolean;
  onToggleMenu: () => void;
  onCloseMenu: () => void;
}) {
  const [pendingStatus, setPendingStatus] = useState<"ON_HOLD" | "READY_TO_SHIP" | null>(null);
  const [reason, setReason] = useState("");
  const [releaseDate, setReleaseDate] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isBatched = order.order_status === "BATCHED";
  // 2026-09-17, corrected three times the same day. A real <select> was
  // tried first — impossible to get right, because a native <select>'s
  // CLOSED state can only ever show the text of whichever <option> is
  // currently selected. Putting the smart label (forShippingDisplayStatus
  // — "Hold" only when genuinely overdue or deliberately re-held,
  // "Awaiting Shipment" for a routine not-yet-due wait) on the ON_HOLD
  // <option> itself made the OPEN dropdown show two IDENTICAL "Awaiting
  // Shipment" entries for the very common routine-wait case. Making that
  // option always literally say "Hold" fixed the open list but broke the
  // CLOSED display instead — every ON_HOLD row, routine or not, then
  // showed "Hold". A styled-button-plus-menu (the next attempt) fixed
  // both, using the row's REAL order_status to decide the one offered
  // action ("Release now" whenever order_status is ON_HOLD, "Put on Hold"
  // otherwise) — but that meant a routine-wait row (badge: "Awaiting
  // Shipment", since it isn't overdue or flagged) still offered "Release
  // now", which read as contradicting its own badge from the user's own
  // seat: "it says Awaiting Shipment, why is Hold not the option here?"
  //
  // This version drives the action from the BADGE instead of the raw
  // status: badge "Hold" → "Release now" (unchanged — always a plain
  // release, whether the hold is overdue or a prior manual flag). Badge
  // "Awaiting Shipment" → "Put on Hold", even when the order is already
  // ON_HOLD (routine, not yet flagged) — the backend's ON_HOLD-target
  // branch now accepts that case too (previously it 409'd unless the
  // order was exactly READY_TO_SHIP), turning a routine wait into a real,
  // reason-and-dated manual hold. That also means `target` can legally
  // equal the row's current `order_status` (re-flagging a routine hold in
  // place isn't a no-op), so this cell no longer blocks same-value calls.
  const badgeLabel = forShippingDisplayStatus(order);
  const badgeClass = badgeLabel === "Hold" ? "badge-hold" : "badge-ready";
  const target: "ON_HOLD" | "READY_TO_SHIP" = badgeLabel === "Hold" ? "READY_TO_SHIP" : "ON_HOLD";
  const actionLabel = target === "ON_HOLD" ? "Put on Hold" : "Release now";

  function startChange(next: "ON_HOLD" | "READY_TO_SHIP") {
    onCloseMenu();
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
      <div style={{ position: "relative", display: "inline-block" }}>
        <button
          type="button"
          className={`badge ${badgeClass} status-dropdown-trigger`}
          disabled={isBatched}
          title={isBatched ? "Already reserved in a shipping batch — void the batch first to change its status." : undefined}
          onClick={onToggleMenu}
        >
          {badgeLabel}
          <span className="status-dropdown-caret" aria-hidden="true">▾</span>
        </button>
        {isMenuOpen && !isBatched && (
          <div className="status-dropdown-menu">
            <button type="button" className="status-dropdown-item" onClick={() => startChange(target)}>
              {actionLabel}
            </button>
          </div>
        )}
      </div>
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
  // Which row's Order Status dropdown is open, if any — lifted up here
  // (rather than local state inside ForShippingStatusCell) so opening one
  // row's menu always closes any other row's still-open menu, instead of
  // several staying open across the table at once (2026-09-17 report).
  const [openStatusMenuId, setOpenStatusMenuId] = useState<string | null>(null);
  if (!rows) return <Loading />;
  if (rows.length === 0) return <div className="empty-state">No orders waiting to ship.</div>;
  // Matches toggleSelectAll's own definition (isBulkSelectable, not just
  // isBlockedByHold) so this header checkbox's checked/indeterminate state
  // can never disagree with what clicking it actually selects.
  const shippable = rows.filter(isBulkSelectable);
  const allSelected = shippable.length > 0 && shippable.every((r) => selectedIds.has(r.id));
  return (
    <div className="stack" style={{ padding: "0.75rem 0 0" }}>
      <table className="data-table sticky-col-checkbox-ordernum-name">
        <thead>
          <tr>
            <th>
              <input type="checkbox" checked={allSelected} onChange={onToggleAll} />
            </th>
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
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const blockedByHold = isBlockedByHold(r);
            return (
              <tr key={r.id} className={r.isSplitShipment ? "row-split-shipment" : undefined}>
                <td>
                  <input
                    type="checkbox"
                    checked={selectedIds.has(r.id)}
                    disabled={blockedByHold}
                    title={blockedByHold ? "Still within its state hold period — can't be shipped yet." : undefined}
                    onChange={() => onToggle(r.id)}
                  />
                </td>
                <td>{r.contract_number}</td>
                <td>{r.shipToName}</td>
                <td>{r.sale_date ? formatDateMMDDYYYY(r.sale_date) : "—"}</td>
                <td><EditableExpectedShipDate orderId={r.id} value={r.eligible_ship_at} onChanged={onStatusChanged} /></td>
                <td><DaysBeforeShipping value={r.daysBeforeShipping} /></td>
                <td>
                  <ForShippingStatusCell
                    order={r}
                    onChanged={onStatusChanged}
                    isMenuOpen={openStatusMenuId === r.id}
                    onToggleMenu={() => setOpenStatusMenuId((cur) => (cur === r.id ? null : r.id))}
                    onCloseMenu={() => setOpenStatusMenuId(null)}
                  />
                </td>
                <td>{r.primary_street_address ?? "—"}</td>
                <td>{r.city ?? "—"}</td>
                <td>{r.state}</td>
                <td>{r.shipToCountry}</td>
                <td>{r.zip ?? "—"}</td>
                <td>{r.primary_phone_raw ?? "—"}</td>
                <td><EditableRemarks orderId={r.id} value={r.special_comments} /></td>
                <td className="row" style={{ flexWrap: "nowrap", gap: "0.25rem" }}>
                  <DeleteOrderButton
                    orderId={r.id}
                    onDeleted={onStatusChanged}
                    disabledReason={r.order_status === "BATCHED" ? "Reserved in a shipping batch — void the batch first." : undefined}
                  />
                  <DeleteOrderButton
                    orderId={r.id}
                    onDeleted={onStatusChanged}
                    kind="CANCELLED"
                    disabledReason={r.order_status === "BATCHED" ? "Reserved in a shipping batch — void the batch first." : undefined}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <SplitShipmentLegend show={rows.some((r) => r.isSplitShipment)} />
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

  // Submitting a blank tracking number is a real, deliberate action here —
  // not a no-op — it deletes the shipment and sends the order back to For
  // Shipping (see the backend's own comment on this branch), so this is
  // never disabled just because the field happens to be empty.
  async function submitTrackingNumber(shipmentId: string) {
    setSaving(true);
    setRowError(null);
    try {
      const res = await api.patch<
        { reverted: true; orderId: string } | { easypostRegistered: boolean; easypostError: string | null; syncedCombinedCount: number }
      >(`/shipments/${shipmentId}/tracking-number`, { tracking_number: trackingInput.trim(), carrier: carrierInput.trim() || undefined });
      setEditingOrderId(null);
      setTrackingInput("");
      setCarrierInput("");
      if ("reverted" in res) {
        setRowWarning("Tracking number cleared — this order moved back to For Shipping.");
      } else {
        const notes: string[] = [];
        if (!res.easypostRegistered) {
          notes.push("Tracking number saved, but EasyPost couldn't register it — status won't update automatically for this shipment.");
        }
        if (res.syncedCombinedCount > 0) {
          notes.push(`Also applied to ${res.syncedCombinedCount} combined order(s) shipping in the same package.`);
        }
        setRowWarning(notes.length > 0 ? notes.join(" ") : null);
      }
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
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.orderId} className={r.isSplitShipment ? "row-split-shipment" : undefined}>
              <td>
                {r.sync_flag && <SyncFlagBadge shipmentId={r.shipmentId} flag={r.sync_flag} onDismissed={onChanged} />}
                {r.contract_number}
              </td>
              <td>{r.shipToName}</td>
              <td>{r.sale_date ? formatDateMMDDYYYY(r.sale_date) : "—"}</td>
              <td>{r.label_created_at ? formatDateMMDDYYYY(r.label_created_at) : "—"}</td>
              <td>{r.primary_street_address ?? "—"}</td>
              <td>{r.city ?? "—"}</td>
              <td>{r.state}</td>
              <td>{r.shipToCountry}</td>
              <td><EditableInvoiceStatus orderId={r.orderId} value={r.invoice_sent} /></td>
              <td>{r.invoiceNumber ?? "—"}</td>
              <td>{r.combinedIndividual}</td>
              <td><EditableRemarks orderId={r.orderId} value={r.special_comments} /></td>
              <td>{r.carrier ?? "—"}</td>
              <td>
                {editingOrderId === r.orderId ? (
                  <div className="row" style={{ flexWrap: "nowrap", gap: "0.35rem" }}>
                    <input
                      autoFocus
                      placeholder="Tracking #"
                      title="Clearing this and saving removes the shipment and moves the order back to For Shipping."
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
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={saving}
                      title={trackingInput.trim() ? undefined : "This will remove the shipment and move the order back to For Shipping."}
                      onClick={() => submitTrackingNumber(r.shipmentId)}
                    >
                      {saving ? "…" : trackingInput.trim() ? "Save" : "Clear & Revert"}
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
              <td className="row" style={{ flexWrap: "nowrap", gap: "0.25rem" }}>
                <DeleteOrderButton orderId={r.orderId} onDeleted={onChanged} />
                <DeleteOrderButton orderId={r.orderId} onDeleted={onChanged} kind="CANCELLED" />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <SplitShipmentLegend show={rows.some((r) => r.isSplitShipment)} />
    </div>
  );
}

function RemovedCancelledTable({ rows, onChanged }: { rows: RemovedCancelledRow[] | null; onChanged: () => void }) {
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
          <th>Actions</th>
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
            <td><EditableRemarks orderId={r.id} value={r.special_comments} /></td>
            <td>{new Date(r.updated_at).toLocaleString()}</td>
            <td className="row" style={{ flexWrap: "nowrap", gap: "0.25rem" }}>
              {r.canRestore ? (
                <RestoreOrderButton orderId={r.id} onRestored={onChanged} iconOnly />
              ) : (
                <DeleteOrderButton orderId={r.id} onDeleted={onChanged} />
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
