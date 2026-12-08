import { Link } from "react-router-dom";
import { formatDateMMDDYYYY } from "../lib/dateFormat";

export interface OrderAgeEndpoint {
  contractNumber: string;
  name: string;
  status: string;
  orderDate: string;
  ageDays: number;
  expectedShipDate: string | null;
}

/**
 * The oldest and the newest order behind "Received, not yet shipped" (2026-12-01 request), so the card says which
 * orders the count spans instead of a bare "Oldest: 102d". Ages come from the customer's Order Date. Each order links
 * to the Shipments tab where it lives, pre-searched. `basePath` is "/shipments-dashboard" for staff and
 * "/smart-access/shipments-dashboard" for Smart Access.
 */
export default function OrderAgeRange({
  oldest,
  newest,
  basePath,
}: {
  oldest: OrderAgeEndpoint | null | undefined;
  newest: OrderAgeEndpoint | null | undefined;
  basePath: string;
}) {
  if (!oldest && !newest) return null;
  return (
    <div className="order-age-range">
      {oldest && <Endpoint label="Oldest" order={oldest} basePath={basePath} />}
      {newest && newest.contractNumber !== oldest?.contractNumber && (
        <Endpoint label="Newest" order={newest} basePath={basePath} />
      )}
    </div>
  );
}

function ageText(days: number): string {
  if (days <= 0) return "today";
  if (days === 1) return "1 day ago";
  return `${days.toLocaleString()} days ago`;
}

function Endpoint({ label, order, basePath }: { label: string; order: OrderAgeEndpoint; basePath: string }) {
  // LABEL_CREATED orders sit on the Shipped tab; everything else still pending sits on For Shipping.
  const tab = order.status === "LABEL_CREATED" ? "shipped" : "for-shipping";
  const href = `${basePath}?tab=${tab}&search=${encodeURIComponent(order.contractNumber)}`;
  return (
    <div className="order-age-endpoint">
      <div className="order-age-head">
        <span className="order-age-label">{label}</span>
        <span className="order-age-days">{ageText(order.ageDays)}</span>
      </div>
      <div className="order-age-body">
        <Link to={href} title="Open this order in Shipments">
          {order.contractNumber}
        </Link>{" "}
        · {order.name}
      </div>
      <div className="micro-copy">
        Ordered {formatDateMMDDYYYY(order.orderDate)}
        {order.expectedShipDate && <> · Expected ship {formatDateMMDDYYYY(order.expectedShipDate)}</>}
      </div>
    </div>
  );
}
