import { useLegendCollapsed } from "./TableLegends";

/**
 * Explains the amber row highlight on the staff Shipments tables.
 *
 * Shown only when at least one row on screen has an open conflict: a later CET
 * upload carried that row's Order Number with a different name or delivery
 * address, and the import kept the uploaded row for review instead of
 * discarding it.
 */
export default function NameConflictLegend({ show }: { show: boolean }) {
  const collapsed = useLegendCollapsed();
  if (!show) return null;
  return (
    <div className="table-legend">
      <span className="legend-swatch legend-swatch-conflict" aria-hidden="true" />
      {collapsed ? (
        <span>Data to review</span>
      ) : (
        <span>
          Data to review — a later upload carried this Order Number with a different name or address. Click "Review
          differences" to choose which one to keep.
        </span>
      )}
    </div>
  );
}
