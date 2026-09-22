/**
 * Explains the burgundy row highlight on For Shipping / Shipped.
 *
 * An order whose components ship separately (the real book/urn case) has
 * one part already shipped while another is still pending — and since this
 * app stores exactly one `order_status` per order, it legitimately shows up
 * in both tabs at once. Without this note that reads as a duplicate or a
 * bug, so the legend renders only when at least one such row is on screen.
 */
export default function SplitShipmentLegend({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <div className="table-legend">
      <span className="legend-swatch" aria-hidden="true" />
      <span>
        Partially shipped — one part of this order has already shipped while another is still pending, so it appears
        under both For Shipping and Shipped.
      </span>
    </div>
  );
}
