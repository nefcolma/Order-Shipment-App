import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../../lib/api";
import StatusBadge from "../../components/StatusBadge";
import OldShipmentStatus from "../../components/OldShipmentStatus";
import TableLegends from "../../components/TableLegends";
import PartialOrEditedLegend from "../../components/PartialOrEditedLegend";
import { isPartialOrEdited } from "../../lib/rowFlags";
import { CheckLabelNameLegend, CheckLabelNameTag } from "../../components/EditRecipientName";
import { ShipDateChangedLegend, ShipDateChangedTag } from "../../components/ShipDateChanged";
import DaysBeforeShipping from "../../components/DaysBeforeShipping";
import { PRIMARY_STATES, type PrimaryState } from "../../lib/primaryStates";
import { formatDateMMDDYYYY } from "../../lib/dateFormat";
import { forShippingDisplayStatus } from "../../lib/forShippingStatus";
import LoadMoreFooter from "../../components/LoadMoreFooter";

type TabKey = "for-shipping" | "shipped" | "removed-cancelled";

const TABS: { key: TabKey; label: string }[] = [
  { key: "for-shipping", label: "For Shipping" },
  { key: "shipped", label: "Shipped" },
  { key: "removed-cancelled", label: "Removed/Cancelled" },
];

// All three lists load in pages as the person scrolls (worker/lib/forShippingPaging.ts, worker/lib/listPaging.ts).
const PAGE_SIZE = 200;

/** `more` appended to `prev`, skipping any row already there (a row can move while someone else edits and reappear on a later page). */
function appendUnique<T>(prev: T[] | null, more: T[], keyOf: (row: T) => string): T[] {
  const seen = new Set((prev ?? []).map(keyOf));
  return [...(prev ?? []), ...more.filter((r) => !seen.has(keyOf(r)))];
}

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
type InvoiceFilter = "ALL" | "NOT_INVOICED" | "INVOICED";
type StatusFilter = "ALL" | "PRE_TRANSIT" | "IN_TRANSIT" | "OUT_FOR_DELIVERY" | "DELIVERED" | "RETURN_TO_SENDER" | "UNKNOWN";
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
  showDateAndInvoice,
  dateFrom,
  dateTo,
  onDateChange,
  invoiceFilter,
  onInvoiceFilterChange,
  showForShippingDates,
  forShippingFrom,
  forShippingTo,
  onForShippingDatesChange,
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
  // Shipped tab only (2026-10-23): a date range on the Processed Date and an Invoice filter.
  showDateAndInvoice: boolean;
  dateFrom: string;
  dateTo: string;
  onDateChange: (from: string, to: string) => void;
  invoiceFilter: InvoiceFilter;
  onInvoiceFilterChange: (v: InvoiceFilter) => void;
  // For Shipping tab only (2026-10-28): a date range on the Expected Ship Date.
  showForShippingDates: boolean;
  forShippingFrom: string;
  forShippingTo: string;
  onForShippingDatesChange: (from: string, to: string) => void;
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
            <option value="IN_TRANSIT">In Transit</option>
            <option value="OUT_FOR_DELIVERY">Out for Delivery</option>
            <option value="DELIVERED">Delivered</option>
            <option value="RETURN_TO_SENDER">Returned to Sender</option>
            <option value="UNKNOWN">Unknown</option>
          </select>
        </label>
      )}
      {showDateAndInvoice && (
        <>
          <label className="row" style={{ gap: "0.4rem", alignItems: "center" }} title="Processed Date (Shipping), in Central time — the days the Billing weeks use. Leave empty for no limit.">
            <span className="ui-label">From</span>
            <input
              type="date"
              value={dateFrom}
              max={dateTo || undefined}
              onChange={(e) => onDateChange(e.target.value, dateTo)}
              style={{ padding: "0.2rem 0.4rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
            />
          </label>
          <label className="row" style={{ gap: "0.4rem", alignItems: "center" }}>
            <span className="ui-label">To</span>
            <input
              type="date"
              value={dateTo}
              min={dateFrom || undefined}
              onChange={(e) => onDateChange(dateFrom, e.target.value)}
              style={{ padding: "0.2rem 0.4rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
            />
          </label>
          {(dateFrom || dateTo) && (
            <button type="button" className="btn" onClick={() => onDateChange("", "")}>
              Clear dates
            </button>
          )}
          <label className="row" style={{ gap: "0.4rem", alignItems: "center" }}>
            <span className="ui-label">Invoice</span>
            <select
              value={invoiceFilter}
              onChange={(e) => onInvoiceFilterChange(e.target.value as InvoiceFilter)}
              style={{ padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
            >
              <option value="ALL">All</option>
              <option value="NOT_INVOICED">Not invoiced</option>
              <option value="INVOICED">Invoiced</option>
            </select>
          </label>
        </>
      )}
      {showForShippingDates && (
        <>
          <label className="row" style={{ gap: "0.4rem", alignItems: "center" }} title="Expected Ship Date, inclusive. Leave empty for no limit.">
            <span className="ui-label">From</span>
            <input
              type="date"
              value={forShippingFrom}
              max={forShippingTo || undefined}
              onChange={(e) => onForShippingDatesChange(e.target.value, forShippingTo)}
              style={{ padding: "0.2rem 0.4rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
            />
          </label>
          <label className="row" style={{ gap: "0.4rem", alignItems: "center" }}>
            <span className="ui-label">To</span>
            <input
              type="date"
              value={forShippingTo}
              min={forShippingFrom || undefined}
              onChange={(e) => onForShippingDatesChange(forShippingFrom, e.target.value)}
              style={{ padding: "0.2rem 0.4rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
            />
          </label>
          {(forShippingFrom || forShippingTo) && (
            <button type="button" className="btn" onClick={() => onForShippingDatesChange("", "")}>
              Clear dates
            </button>
          )}
        </>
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
  address_edited_at: string | null;
  recipient_name_edited_at: string | null;
  ship_date_changed_at: string | null;
  ship_date_previous: string | null;
  hold_override_days: number | null;
  hold_override_reason: string | null;
}

interface ShippedRow extends CommonOrderFields {
  orderId: string;
  shipmentId: string;
  // Per-package note (e.g. "2 BOOKS" on a re-send).
  shipmentRemarks: string | null;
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
  address_edited_at: string | null;
  recipient_name_edited_at: string | null;
  // UNKNOWN at EasyPost for 150+ days: shown as "Old shipment" (see worker/lib/oldShipments.ts).
  isOldShipment: boolean;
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
  address_edited_at: string | null;
  recipient_name_edited_at: string | null;
  ship_date_changed_at: string | null;
  ship_date_previous: string | null;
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
  const [forShippingMatching, setForShippingMatching] = useState<number | null>(null);
  const [shippedMatching, setShippedMatching] = useState<number | null>(null);
  const [removedMatching, setRemovedMatching] = useState<number | null>(null);
  // Paging of the list on screen — same scheme as the staff page (worker/lib/forShippingPaging.ts, worker/lib/
  // listPaging.ts): all three tabs load in pages as the person scrolls. The cursor for the next page (null = all
  // loaded) and whether a page is on its way / failed. `loadSeqRef` is bumped by every full reload so an answer from
  // a superseded request is discarded.
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMoreRows, setLoadingMoreRows] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const nextCursorRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const loadMoreRef = useRef<() => void>(() => {});
  const sheetBodyRef = useRef<HTMLDivElement>(null);
  const [shipped, setShipped] = useState<ShippedRow[] | null>(null);
  const [removedCancelled, setRemovedCancelled] = useState<RemovedCancelledRow[] | null>(null);
  const [error, setError] = useState(false);
  const [groupFilter, setGroupFilter] = useState<GroupFilter>("ALL");
  const [stateFilter, setStateFilter] = useState<StateFilter>("ALL");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("ALL");
  // Date range + invoice filter, Shipped tab only.
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [invoiceFilter, setInvoiceFilter] = useState<InvoiceFilter>("ALL");
  // Date range of the For Shipping tab, on the Expected Ship Date (kept apart from the Shipped tab's Processed Date range above: different date, different meaning).
  const [forShippingFrom, setForShippingFrom] = useState("");
  const [forShippingTo, setForShippingTo] = useState("");
  // ?search= pre-fills the search box (links from the Dashboard's oldest/newest order).
  const [searchQuery, setSearchQuery] = useState(() => params.get("search") ?? "");
  const [debouncedSearch, setDebouncedSearch] = useState(() => (params.get("search") ?? "").trim());
  const [locateResult, setLocateResult] = useState<{ forShipping: boolean; shipped: boolean; removedCancelled: boolean } | null>(null);

  // Already filtered server-side (see the staff Shipments Dashboard's
  // identical fix) — kept these names to avoid touching every call site.
  const filteredForShipping = forShipping;
  // Any filter in effect (so the header can say how many rows match, next to the unfiltered Total).
  const forShippingFiltered = groupFilter !== "ALL" || stateFilter !== "ALL" || debouncedSearch !== "" || forShippingFrom !== "" || forShippingTo !== "";
  const shippedFiltered =
    groupFilter !== "ALL" || stateFilter !== "ALL" || debouncedSearch !== "" || statusFilter !== "ALL" || dateFrom !== "" || dateTo !== "" || invoiceFilter !== "ALL";
  const removedFiltered = groupFilter !== "ALL" || stateFilter !== "ALL" || debouncedSearch !== "";
  const filteredShipped = shipped;
  const filteredRemovedCancelled = removedCancelled;

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchQuery.trim()), 300);
    return () => clearTimeout(t);
  }, [searchQuery]);

  // The For Shipping filters as query parameters — shared by the list and its next pages. The date range (on the
  // Expected Ship Date) only applies while For Shipping is the open tab (the page also fetches For Shipping in the
  // background on other tabs, for the header counts, and a range must never change those).
  function forShippingFilterParams(withDates: boolean): URLSearchParams {
    const p = new URLSearchParams();
    if (groupFilter !== "ALL") p.set("group", groupFilter);
    if (stateFilter !== "ALL") p.set("state", stateFilter);
    if (debouncedSearch) p.set("search", debouncedSearch);
    if (withDates) {
      if (forShippingFrom) p.set("from", forShippingFrom);
      if (forShippingTo) p.set("to", forShippingTo);
    }
    return p;
  }

  function shippedFilterParams(): URLSearchParams {
    const p = new URLSearchParams();
    if (groupFilter !== "ALL") p.set("group", groupFilter);
    if (stateFilter !== "ALL") p.set("state", stateFilter);
    if (debouncedSearch) p.set("search", debouncedSearch);
    if (statusFilter !== "ALL") p.set("status", statusFilter);
    if (dateFrom) p.set("from", dateFrom);
    if (dateTo) p.set("to", dateTo);
    if (invoiceFilter !== "ALL") p.set("invoice", invoiceFilter);
    return p;
  }

  function removedFilterParams(): URLSearchParams {
    const p = new URLSearchParams();
    if (groupFilter !== "ALL") p.set("group", groupFilter);
    if (stateFilter !== "ALL") p.set("state", stateFilter);
    if (debouncedSearch) p.set("search", debouncedSearch);
    return p;
  }

  useEffect(() => {
    setError(false);
    const onForShippingTab = activeTab === "for-shipping";
    // On another tab only the header counts are needed from For Shipping, so a single row is asked for.
    const forShippingParams = forShippingFilterParams(onForShippingTab);
    forShippingParams.set("limit", onForShippingTab ? String(PAGE_SIZE) : "1");
    const shippedParams = shippedFilterParams();
    shippedParams.set("limit", String(PAGE_SIZE));
    const removedParams = removedFilterParams();
    removedParams.set("limit", String(PAGE_SIZE));

    // A new full load supersedes any next page still on its way.
    const seq = ++loadSeqRef.current;
    loadingMoreRef.current = false;
    setLoadingMoreRows(false);
    setLoadMoreError(false);
    sheetBodyRef.current?.scrollTo({ top: 0 });

    // Only the visible tab is fetched — same D1 rows_read fix as the staff
    // page (see migration 0014); For Shipping stays unconditional because
    // it's the cheap, fully-indexed one and the header's "Total" reads
    // from it on every tab.
    Promise.all([
      api.get<{ todayDateKey: string; total: number; matchingCount: number; orders: ForShippingRow[]; nextCursor: string | null }>(
        `/smart-access/data/shipments-dashboard/for-shipping?${forShippingParams}`,
      ),
      activeTab === "shipped"
        ? api.get<{ shipments: ShippedRow[]; matchingCount: number; nextCursor: string | null }>(`/smart-access/data/shipments-dashboard/shipped?${shippedParams}`)
        : Promise.resolve(null),
      activeTab === "removed-cancelled"
        ? api.get<{ orders: RemovedCancelledRow[]; matchingCount: number; nextCursor: string | null }>(
            `/smart-access/data/shipments-dashboard/removed-cancelled?${removedParams}`,
          )
        : Promise.resolve(null),
    ])
      .then(([fs, sh, rc]) => {
        if (seq !== loadSeqRef.current) return; // a newer load has started; its answer is the one that counts
        if (onForShippingTab) {
          setForShipping(fs.orders);
          nextCursorRef.current = fs.nextCursor;
          setNextCursor(fs.nextCursor);
        }
        setTodayDateKey(fs.todayDateKey);
        setForShippingTotal(fs.total);
        setForShippingMatching(fs.matchingCount);
        if (sh) {
          setShipped(sh.shipments);
          setShippedMatching(sh.matchingCount);
          nextCursorRef.current = sh.nextCursor;
          setNextCursor(sh.nextCursor);
        }
        if (rc) {
          setRemovedCancelled(rc.orders);
          setRemovedMatching(rc.matchingCount);
          nextCursorRef.current = rc.nextCursor;
          setNextCursor(rc.nextCursor);
        }
      })
      .catch(() => {
        if (seq === loadSeqRef.current) setError(true);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, groupFilter, stateFilter, statusFilter, dateFrom, dateTo, invoiceFilter, forShippingFrom, forShippingTo, debouncedSearch]);

  // The next page of the list on screen, appended below what is already there. Runs when the end of the list scrolls
  // into view (LoadMoreFooter) or when the "Load more" / "Retry" button is pressed. A row that moved while someone
  // else was editing could show up again on a later page; it is never listed twice.
  async function loadMoreRows() {
    const cursor = nextCursorRef.current;
    if (!cursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMoreRows(true);
    setLoadMoreError(false);
    const seq = loadSeqRef.current;
    try {
      if (activeTab === "for-shipping") {
        const params = forShippingFilterParams(true);
        params.set("cursor", cursor);
        const res = await api.get<{ orders: ForShippingRow[]; nextCursor: string | null }>(
          `/smart-access/data/shipments-dashboard/for-shipping?${params}`,
        );
        if (seq !== loadSeqRef.current) return;
        setForShipping((prev) => appendUnique(prev, res.orders, (r) => r.id));
        nextCursorRef.current = res.nextCursor;
        setNextCursor(res.nextCursor);
      } else if (activeTab === "shipped") {
        const params = shippedFilterParams();
        params.set("cursor", cursor);
        const res = await api.get<{ shipments: ShippedRow[]; nextCursor: string | null }>(`/smart-access/data/shipments-dashboard/shipped?${params}`);
        if (seq !== loadSeqRef.current) return;
        setShipped((prev) => appendUnique(prev, res.shipments, (r) => r.shipmentId));
        nextCursorRef.current = res.nextCursor;
        setNextCursor(res.nextCursor);
      } else {
        const params = removedFilterParams();
        params.set("cursor", cursor);
        const res = await api.get<{ orders: RemovedCancelledRow[]; nextCursor: string | null }>(
          `/smart-access/data/shipments-dashboard/removed-cancelled?${params}`,
        );
        if (seq !== loadSeqRef.current) return;
        setRemovedCancelled((prev) => appendUnique(prev, res.orders, (r) => r.id));
        nextCursorRef.current = res.nextCursor;
        setNextCursor(res.nextCursor);
      }
    } catch {
      if (seq === loadSeqRef.current) setLoadMoreError(true);
    } finally {
      if (seq === loadSeqRef.current) {
        loadingMoreRef.current = false;
        setLoadingMoreRows(false);
      }
    }
  }
  loadMoreRef.current = loadMoreRows;
  const requestMoreRows = useCallback(() => loadMoreRef.current(), []);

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

  // Which legends apply to the rows on screen (the strip under the table shows only those).
  const showPartialLegend =
    (activeTab === "for-shipping" && (filteredForShipping ?? []).some(isPartialOrEdited)) ||
    (activeTab === "shipped" && (filteredShipped ?? []).some(isPartialOrEdited)) ||
    (activeTab === "removed-cancelled" && (filteredRemovedCancelled ?? []).some(isPartialOrEdited));
  const showLabelLegend =
    (activeTab === "for-shipping" && (filteredForShipping ?? []).some((r) => Boolean(r.recipient_name_edited_at))) ||
    (activeTab === "shipped" && (filteredShipped ?? []).some((r) => Boolean(r.recipient_name_edited_at))) ||
    (activeTab === "removed-cancelled" && (filteredRemovedCancelled ?? []).some((r) => Boolean(r.recipient_name_edited_at)));
  const showDateLegend =
    (activeTab === "for-shipping" && (filteredForShipping ?? []).some((r) => Boolean(r.ship_date_changed_at))) ||
    (activeTab === "removed-cancelled" && (filteredRemovedCancelled ?? []).some((r) => Boolean(r.ship_date_changed_at)));

  return (
    <div className="stack page-fill">
      <div className="page-header">
        <div>
          <h1>Shipments</h1>
          <p className="ui-label">
            A live, read-only view of orders across the shipping lifecycle
            {todayDateKey && ` · Date Today: ${todayDateKey}`}
            {forShippingTotal !== null && ` · Total: ${forShippingTotal}`}
            {activeTab === "for-shipping" && forShippingFiltered && forShippingMatching !== null && ` · Matching your filters: ${forShippingMatching}`}
            {activeTab === "shipped" && shippedFiltered && shippedMatching !== null && ` · Matching your filters: ${shippedMatching}`}
            {activeTab === "removed-cancelled" && removedFiltered && removedMatching !== null && ` · Matching your filters: ${removedMatching}`}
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
        showDateAndInvoice={activeTab === "shipped"}
        dateFrom={dateFrom}
        dateTo={dateTo}
        onDateChange={(from, to) => {
          setDateFrom(from);
          setDateTo(to);
        }}
        invoiceFilter={invoiceFilter}
        onInvoiceFilterChange={setInvoiceFilter}
        showForShippingDates={activeTab === "for-shipping"}
        forShippingFrom={forShippingFrom}
        forShippingTo={forShippingTo}
        onForShippingDatesChange={(from, to) => {
          setForShippingFrom(from);
          setForShippingTo(to);
        }}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
      />

      {debouncedSearch && locateResult && <LocateHint activeTab={activeTab} searchTerm={debouncedSearch} result={locateResult} />}

      {error && <div className="error-state">Couldn't load the dashboard.</div>}

      {!error && (
        <div className="sheet">
          <div className="sheet-body" ref={sheetBodyRef}>
            {activeTab === "for-shipping" && (
              <>
                <ForShippingTable rows={filteredForShipping} />
                {filteredForShipping && filteredForShipping.length > 0 && (
                  <LoadMoreFooter
                    shown={filteredForShipping.length}
                    total={forShippingMatching ?? filteredForShipping.length}
                    hasMore={nextCursor !== null}
                    loading={loadingMoreRows}
                    error={loadMoreError}
                    onLoadMore={requestMoreRows}
                    noun={forShippingFiltered ? "matching orders" : "orders"}
                  />
                )}
              </>
            )}
            {activeTab === "shipped" && (
              <>
                <ShippedTable rows={filteredShipped} />
                {filteredShipped && filteredShipped.length > 0 && (
                  <LoadMoreFooter
                    shown={filteredShipped.length}
                    total={shippedMatching ?? filteredShipped.length}
                    hasMore={nextCursor !== null}
                    loading={loadingMoreRows}
                    error={loadMoreError}
                    onLoadMore={requestMoreRows}
                    noun={shippedFiltered ? "matching shipments" : "shipments"}
                  />
                )}
              </>
            )}
            {activeTab === "removed-cancelled" && (
              <>
                <RemovedCancelledTable rows={filteredRemovedCancelled} />
                {filteredRemovedCancelled && filteredRemovedCancelled.length > 0 && (
                  <LoadMoreFooter
                    shown={filteredRemovedCancelled.length}
                    total={removedMatching ?? filteredRemovedCancelled.length}
                    hasMore={nextCursor !== null}
                    loading={loadingMoreRows}
                    error={loadMoreError}
                    onLoadMore={requestMoreRows}
                    noun={removedFiltered ? "matching orders" : "orders"}
                  />
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* Outside the scrolling frame (2026-10-14, mirrors the staff page) so
          the legend is always visible without scrolling past every order. */}
      {!error && (
        <TableLegends visible={showPartialLegend || showLabelLegend || showDateLegend}>
          <PartialOrEditedLegend show={showPartialLegend} />
          <CheckLabelNameLegend show={showLabelLegend} />
          <ShipDateChangedLegend show={showDateLegend} />
        </TableLegends>
      )}
    </div>
  );
}

function ForShippingTable({ rows }: { rows: ForShippingRow[] | null }) {
  if (!rows) return <Loading />;
  if (rows.length === 0) return <div className="empty-state">No orders waiting to ship.</div>;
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
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id} className={isPartialOrEdited(r) ? "row-partial-or-edited" : undefined}>
            <td>{r.contract_number}</td>
            <td>
              {r.shipToName}
              <CheckLabelNameTag editedAt={r.recipient_name_edited_at} />
            </td>
            <td>{r.sale_date ? formatDateMMDDYYYY(r.sale_date) : "—"}</td>
            <td>
              {formatDateMMDDYYYY(r.eligible_ship_at)}
              <ShipDateChangedTag changedAt={r.ship_date_changed_at} previous={r.ship_date_previous} />
            </td>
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
  );
}

function ShippedTable({ rows }: { rows: ShippedRow[] | null }) {
  if (!rows) return <Loading />;
  if (rows.length === 0) return <div className="empty-state">No shipped orders yet.</div>;
  return (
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
          <tr key={r.shipmentId} className={isPartialOrEdited(r) ? "row-partial-or-edited" : undefined}>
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
                    background: r.sync_flag === "NEW" ? "var(--color-fill-success)" : "var(--color-accent)",
                    marginRight: "0.4rem",
                  }}
                >
                  {r.sync_flag === "NEW" ? "New" : "Updated"}
                </span>
              )}
              {r.contract_number}
            </td>
            <td>
              {r.shipToName}
              <CheckLabelNameTag editedAt={r.recipient_name_edited_at} />
            </td>
            <td>{r.sale_date ? formatDateMMDDYYYY(r.sale_date) : "—"}</td>
            <td>{r.label_created_at ? formatDateMMDDYYYY(r.label_created_at) : "—"}</td>
            <td>{r.primary_street_address ?? "—"}</td>
            <td>{r.city ?? "—"}</td>
            <td>{r.state}</td>
            <td>{r.shipToCountry}</td>
            <td>{r.invoice_sent === "YES" ? "Yes" : r.invoice_sent === "NO" ? "No" : "—"}</td>
            <td>{r.invoiceNumber ?? "—"}</td>
            <td>{r.combinedIndividual}</td>
            <td>
              {r.special_comments ?? "—"}
              {r.shipmentRemarks && <div className="muted" style={{ fontSize: "0.75rem" }}>This package: {r.shipmentRemarks}</div>}
            </td>
            <td>{r.carrier ?? "—"}</td>
            <td>{r.tracking_number ?? "—"}</td>
            <td>{r.isOldShipment ? <OldShipmentStatus /> : <StatusBadge status={r.normalized_status} />}</td>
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
          <tr key={r.id} className={isPartialOrEdited(r) ? "row-partial-or-edited" : undefined}>
            <td>{r.contract_number}</td>
            <td>
              {r.shipToName}
              <CheckLabelNameTag editedAt={r.recipient_name_edited_at} />
            </td>
            <td>{r.sale_date ? formatDateMMDDYYYY(r.sale_date) : "—"}</td>
            <td>
              {formatDateMMDDYYYY(r.eligible_ship_at)}
              <ShipDateChangedTag changedAt={r.ship_date_changed_at} previous={r.ship_date_previous} />
            </td>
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
