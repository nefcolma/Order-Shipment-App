import { useLegendCollapsed } from "./TableLegends";

/**
 * Explains the burgundy row highlight on the Shipments tables. One colour covers two situations (see
 * src/lib/rowFlags.ts):
 *
 *  - Partial shipment. An order whose components ship separately (the real book/urn case) has one part already
 *    shipped while another is still pending — and since this app stores exactly one `order_status` per order, it
 *    legitimately shows up in both tabs at once. Without this note that reads as a duplicate or a bug.
 *  - Edited address. The order's delivery address was changed inside the app after it was loaded, so what staff are
 *    about to ship to is not what the order came in with (2026-10-30, explicit request: same colour and legend).
 *  - Edited recipient name (2026-11-09): same colour; the row also carries a "Check label name" tag with its own legend.
 *
 * Renders only when at least one such row is on screen.
 */
export default function PartialOrEditedLegend({ show }: { show: boolean }) {
  const collapsed = useLegendCollapsed();
  if (!show) return null;
  return (
    <div className="table-legend">
      <span className="legend-swatch" aria-hidden="true" />
      {collapsed ? (
        <span>Partial shipment or edited address/name</span>
      ) : (
        <span>
          Partial shipment or edited address — part of this order has already shipped while another part is still pending
          (so it appears under both For Shipping and Shipped), or its delivery address or recipient name was changed after
          the order was loaded.
        </span>
      )}
    </div>
  );
}
