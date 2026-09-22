import { useEffect, useState } from "react";
import { api, ApiError } from "../lib/api";
import Modal from "./Modal";

// Mirrors worker/db/types.ts's ReportTemplateKey verbatim, redeclared
// locally rather than imported — this frontend has no existing precedent
// for importing types directly from worker/db/types (every other shared
// shape, e.g. CommonOrderFields.category, is redeclared locally instead).
type ReportBucket = "SMART_INDIVIDUAL" | "SMART_COMBINED" | "LEGACY_INDIVIDUAL" | "LEGACY_COMBINED";

interface PreviewOrder {
  orderId: string;
  contractNumber: string;
  shipToName: string;
  state: string;
  category: "SMART" | "LEGACY";
  reportBucket: ReportBucket;
  saleDate: string | null;
  eligibleShipAt: string;
}

interface PreviewResponse {
  orders: PreviewOrder[];
  skippedUncategorizedCount: number;
}

/**
 * Shown before "Generate & download reports" actually generates anything —
 * lets staff review exactly who's about to ship today and deselect anyone
 * who shouldn't go out, per explicit request. Fetches the read-only
 * GET /shipping-batches/preview (same eligibility + Combined/Individual
 * grouping logic the real generation endpoint uses) and, on confirm, hands
 * the approved order ids back to the caller to actually generate + download.
 *
 * Known, deliberate display-only limitation: if a staff member deselects
 * one member of a real Combined pair, this table's own "Combined/
 * Individual" column doesn't live-recompute the remaining sibling's label
 * (that would mean duplicating the grouping logic client-side — the exact
 * "duplicated logic drifts apart" bug class this app avoids elsewhere). The
 * real generated file is always correct regardless (the backend recomputes
 * grouping from the final approved set) — only this preview's own display
 * can look momentarily stale between unchecking a box and confirming.
 */
export default function GenerateReportsPreviewModal({
  onClose,
  onApprove,
  generating,
  error,
}: {
  onClose: () => void;
  onApprove: (approvedOrderIds: string[]) => void;
  generating: boolean;
  error: string | null;
}) {
  const [orders, setOrders] = useState<PreviewOrder[] | null>(null);
  const [skippedUncategorizedCount, setSkippedUncategorizedCount] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [deselectedIds, setDeselectedIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    api
      .get<PreviewResponse>("/shipping-batches/preview")
      .then((res) => {
        if (cancelled) return;
        setOrders(res.orders);
        setSkippedUncategorizedCount(res.skippedUncategorizedCount);
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err instanceof ApiError ? err.message : "Could not load the preview.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  function toggle(orderId: string) {
    setDeselectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(orderId)) next.delete(orderId);
      else next.add(orderId);
      return next;
    });
  }

  function toggleAll() {
    setDeselectedIds((prev) => (prev.size === 0 ? new Set((orders ?? []).map((o) => o.orderId)) : new Set()));
  }

  const selectedCount = (orders?.length ?? 0) - deselectedIds.size;

  return (
    <Modal onClose={onClose} closeDisabled={generating} labelledBy="preview-reports-title" width="56rem">
      <div className="stack">
        <div>
          <h3 id="preview-reports-title">Review orders before generating reports</h3>
          <p className="ui-label">
            These are the orders that will ship today. Deselect any that shouldn't be included, then generate — only the
            approved orders will be batched and downloaded.
          </p>
        </div>

        {loadError && <div className="banner banner-error">{loadError}</div>}
        {error && <div className="banner banner-error">{error}</div>}

        {orders === null && !loadError && (
          <div className="stack" style={{ padding: "1rem 0" }}>
            <div className="skeleton" style={{ height: "1.5rem" }} />
            <div className="skeleton" style={{ height: "1.5rem" }} />
            <div className="skeleton" style={{ height: "1.5rem" }} />
          </div>
        )}

        {orders !== null && orders.length === 0 && <div className="empty-state">No orders are ready to ship right now.</div>}

        {orders !== null && orders.length > 0 && (
          <>
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <span className="ui-label">
                {selectedCount} of {orders.length} selected
                {skippedUncategorizedCount > 0 &&
                  ` · ${skippedUncategorizedCount} order(s) skipped (missing Smart/Legacy category)`}
              </span>
            </div>
            <div className="modal-body-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>
                      <input type="checkbox" checked={deselectedIds.size === 0} onChange={toggleAll} />
                    </th>
                    <th>Order Number</th>
                    <th>Ship To - Name</th>
                    <th>State</th>
                    <th>Category</th>
                    <th>Combined/Individual</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((o) => (
                    <tr key={o.orderId}>
                      <td>
                        <input type="checkbox" checked={!deselectedIds.has(o.orderId)} onChange={() => toggle(o.orderId)} />
                      </td>
                      <td>{o.contractNumber}</td>
                      <td>{o.shipToName}</td>
                      <td>{o.state}</td>
                      <td>{o.category === "SMART" ? "Smart" : "Legacy"}</td>
                      <td>{o.reportBucket.includes("COMBINED") ? "Combined" : "Individual"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={onClose} disabled={generating}>
            Cancel
          </button>
          {orders !== null && orders.length > 0 && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={generating || selectedCount === 0}
              onClick={() => onApprove(orders.filter((o) => !deselectedIds.has(o.orderId)).map((o) => o.orderId))}
            >
              {generating ? "Generating…" : "Generate & Download"}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
