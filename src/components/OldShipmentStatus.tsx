import { useId, useState } from "react";
import { ChevronDownIcon } from "./icons";

/**
 * Status cell for an "old shipment" (an UNKNOWN shipment 150+ days old — see
 * worker/lib/oldShipments.ts): a gray label with an arrow that opens the
 * explanation underneath. Purely local UI state, so the read-only Smart Access
 * page uses it unchanged.
 */
export default function OldShipmentStatus() {
  const [open, setOpen] = useState(false);
  const noteId = useId();
  return (
    <div className="old-shipment">
      <button
        type="button"
        className="old-shipment-toggle"
        aria-expanded={open}
        aria-controls={noteId}
        onClick={() => setOpen((v) => !v)}
        title={open ? "Hide details" : "Why is there no status?"}
      >
        <span className="badge badge-neutral">OLD SHIPMENT</span>
        <ChevronDownIcon className={`old-shipment-chevron${open ? " expanded" : ""}`} aria-hidden="true" />
      </button>
      {open && (
        <p id={noteId} className="old-shipment-note">
          No tracking history. EasyPost has no tracking events for this tracking number (the shipment is more than 150 days old), so its status can't be updated here. Check the carrier's website. It is skipped when statuses are updated.
        </p>
      )}
    </div>
  );
}
