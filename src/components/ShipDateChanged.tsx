import { formatDateMMDDYYYY } from "../lib/dateFormat";
import { useLegendCollapsed } from "./TableLegends";

/**
 * "Date changed" — shown under the Expected Ship Date when staff changed that date by hand (2026-11-25, explicit
 * request; real case 8301000157722, held until 12/28 because the customer asked to wait). Set by the server on every
 * manual date change — Hold with a date, Release now, the date editor, the ±1-day adjustment, a state change that
 * recalculates the hold (`orders.ship_date_changed_at`, migration 0028). Violet so it can't be mistaken for the blue
 * "Check label name" tag.
 */
export function ShipDateChangedTag({
  changedAt,
  previous,
}: {
  changedAt: string | null | undefined;
  previous: string | null | undefined;
}) {
  if (!changedAt) return null;
  const title = previous
    ? `Expected Ship Date changed on ${formatDateMMDDYYYY(changedAt)} — originally ${formatDateMMDDYYYY(previous)}. The reason is in the Audit Log.`
    : `Expected Ship Date changed on ${formatDateMMDDYYYY(changedAt)}. The reason is in the Audit Log.`;
  return (
    <div>
      <span className="date-changed-tag" title={title}>
        Date changed
      </span>
      {previous && <div className="date-changed-previous">originally {formatDateMMDDYYYY(previous)}</div>}
    </div>
  );
}

export function ShipDateChangedLegend({ show }: { show: boolean }) {
  const collapsed = useLegendCollapsed();
  if (!show) return null;
  return (
    <div className="table-legend">
      <span className="date-changed-tag" aria-hidden="true">
        Date changed
      </span>
      {!collapsed && (
        <span>
          The Expected Ship Date was changed by hand after the order was loaded (for example, put on Hold because the
          customer asked to wait). Under the tag is the original date; the reason is in the Audit Log.
        </span>
      )}
    </div>
  );
}
