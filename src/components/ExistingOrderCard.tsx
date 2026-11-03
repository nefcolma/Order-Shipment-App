import { Link } from "react-router-dom";
import StatusBadge from "./StatusBadge";
import { formatDateMMDDYYYY } from "../lib/dateFormat";

/**
 * The order that is ALREADY in the system when an uploaded CET row repeats its
 * Order Number. Mirrors worker/lib/existingOrderContext.ts's
 * ExistingOrderContext (redeclared locally — this frontend never imports
 * types from the worker).
 */
export interface ExistingOrderInfo {
  orderId: string;
  contractNumber: string;
  name: string;
  purchaserName: string | null;
  address: string;
  saleDate: string | null;
  saleEntryDate: string;
  category: "SMART" | "LEGACY" | null;
  orderStatus: string;
  deleted: boolean;
  softDeleteKind: "DELETED" | "CANCELLED" | null;
  importMode: string;
  importedFrom: string | null;
  importedAt: string | null;
  trackingNumber: string | null;
  carrier: string | null;
  shippedOn: string | null;
  shipmentCount: number;
}

const FOR_SHIPPING_STATUSES = ["ON_HOLD", "READY_TO_SHIP", "BATCHED"];

/** Where this order currently lives in the app, so the link lands on it. */
function locationOf(o: ExistingOrderInfo): { to: string; label: string } {
  if (o.deleted && o.softDeleteKind !== "CANCELLED") return { to: "/deleted-orders", label: "Deleted Orders" };
  const search = `search=${encodeURIComponent(o.contractNumber)}`;
  if (o.deleted || o.orderStatus === "CANCELED") {
    return { to: `/shipments-dashboard?tab=removed-cancelled&${search}`, label: "Removed/Cancelled" };
  }
  if (FOR_SHIPPING_STATUSES.includes(o.orderStatus)) {
    return { to: `/shipments-dashboard?tab=for-shipping&${search}`, label: "For Shipping" };
  }
  return { to: `/shipments-dashboard?tab=shipped&${search}`, label: "Shipped" };
}

/**
 * Compact "this is the order that was already there" box, shown under every
 * skipped duplicate — even an identical one — so staff have the whole picture
 * (who, where, what status, which upload created it) without leaving the page.
 */
export default function ExistingOrderCard({ order }: { order: ExistingOrderInfo | null | undefined }) {
  if (!order) return null;
  const where = locationOf(order);
  return (
    <div className="existing-order-card">
      <div className="existing-order-card-title">Already in the system</div>
      <div>
        <strong>{order.name}</strong>
        {order.purchaserName && order.purchaserName !== order.name ? (
          <span className="muted"> · purchaser {order.purchaserName}</span>
        ) : null}
      </div>
      <div className="muted">{order.address || "No address on file"}</div>
      <div className="existing-order-card-meta">
        <span>
          Order Date {order.saleDate ? formatDateMMDDYYYY(order.saleDate) : "—"}
        </span>
        <StatusBadge status={order.orderStatus} />
        {order.deleted ? <span className="badge badge-neutral">{order.softDeleteKind === "CANCELLED" ? "cancelled by staff" : "deleted"}</span> : null}
        {order.category ? <span className="muted">{order.category === "LEGACY" ? "Legacy" : "Smart"}</span> : null}
      </div>
      <div className="muted">
        {order.importedFrom
          ? `Created by ${order.importedFrom}${order.importedAt ? ` on ${formatDateMMDDYYYY(order.importedAt)}` : ""}`
          : "Origin unknown"}
        {order.trackingNumber
          ? ` · Shipped ${order.shippedOn ? formatDateMMDDYYYY(order.shippedOn) : ""} ${order.carrier ?? ""} ${order.trackingNumber}`.replace(/\s+/g, " ")
          : order.shipmentCount > 0
            ? ` · Marked shipped ${order.shippedOn ? formatDateMMDDYYYY(order.shippedOn) : ""}, no tracking number yet`.replace(/\s+/g, " ")
            : ""}
      </div>
      <Link to={where.to} className="existing-order-card-link">
        Find it in {where.label} →
      </Link>
    </div>
  );
}
