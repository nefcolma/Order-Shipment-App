import { useState } from "react";
import { api, ApiError } from "../lib/api";
import Modal from "./Modal";
import { CheckLabelNameTag, EditRecipientNameButton, type EditableNameOrder } from "./EditRecipientName";

/**
 * One open conflict: a later CET upload carried this order's Order Number with
 * a DIFFERENT name and/or delivery address. The import kept that row for review
 * instead of discarding it (worker/lib/nameConflicts.ts).
 */
export interface NameConflictInfo {
  issueId: string;
  orderId: string;
  incomingName: string;
  incomingAddress: string;
  /** What differs from the order on file. */
  nameDiffers: boolean;
  addressDiffers: boolean;
  sourceFile: string | null;
  detectedAt: string;
}

/**
 * "Ship To - Name" cell for the staff Shipments tables: the name, a pencil to
 * edit it (2026-11-09, staff only), a "Check label name" tag once it has been
 * edited, and — when the order has an open conflict — a small "Review
 * differences" button that opens a side-by-side comparison where staff choose
 * which record to keep.
 *
 * Not used by the Smart Access mirror, which is read-only and is never sent
 * conflict data at all (see worker/routes/shipmentsDashboard.ts).
 */
export default function ShipToNameCell({
  orderId,
  name,
  contractNumber,
  isLegacy,
  currentAddress,
  conflicts,
  onResolved,
  nameEdit,
  nameEditedAt,
}: {
  orderId: string;
  name: string;
  contractNumber: string;
  isLegacy: boolean;
  currentAddress: string;
  conflicts: NameConflictInfo[] | undefined;
  onResolved: () => void;
  /** When given, a pencil next to the name opens the edit-name dialog (staff only; omitted for read-only rows). */
  nameEdit?: EditableNameOrder;
  /** Set when the recipient name was edited in the app — shows the "Check label name" tag. */
  nameEditedAt?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const hasConflict = (conflicts?.length ?? 0) > 0;

  return (
    <>
      {nameEdit ? (
        <span className="row" style={{ flexWrap: "nowrap", gap: "0.35rem", alignItems: "flex-start" }}>
          <span>{name}</span>
          <EditRecipientNameButton order={nameEdit} onSaved={onResolved} />
        </span>
      ) : (
        name
      )}
      <CheckLabelNameTag editedAt={nameEditedAt} />
      {hasConflict && (
        <div>
          <button
            type="button"
            className="name-conflict-btn"
            onClick={() => setOpen(true)}
            title="A later upload carried this Order Number with a different name or address — click to choose which to keep."
          >
            Review differences
          </button>
        </div>
      )}
      {open && conflicts && (
        <NameConflictModal
          orderId={orderId}
          contractNumber={contractNumber}
          currentName={name}
          currentAddress={currentAddress}
          prefix={isLegacy ? "Legacy_" : ""}
          conflicts={conflicts}
          onClose={() => setOpen(false)}
          onResolved={() => {
            setOpen(false);
            onResolved();
          }}
        />
      )}
    </>
  );
}

function NameConflictModal({
  orderId,
  contractNumber,
  currentName,
  currentAddress,
  prefix,
  conflicts,
  onClose,
  onResolved,
}: {
  orderId: string;
  contractNumber: string;
  currentName: string;
  currentAddress: string;
  prefix: string;
  conflicts: NameConflictInfo[];
  onClose: () => void;
  onResolved: () => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const describeDiff = (c: NameConflictInfo) =>
    c.nameDiffers && c.addressDiffers ? "name and delivery address" : c.addressDiffers ? "delivery address" : "name";

  async function resolve(issueId: string, action: "KEEP_CURRENT" | "USE_NEW") {
    setBusyId(issueId);
    setError(null);
    try {
      await api.post(`/orders/${orderId}/name-conflicts/${issueId}/resolve`, { action });
      onResolved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save your choice. Please try again.");
      setBusyId(null);
    }
  }

  return (
    <Modal onClose={onClose} labelledBy="name-conflict-title" width="40rem" closeDisabled={busyId !== null}>
      <div>
        <h2 id="name-conflict-title" style={{ margin: 0 }}>
          Which record is correct?
        </h2>
        <p className="muted" style={{ margin: "0.25rem 0 0" }}>
          Order Number <strong>{contractNumber}</strong> is already registered, but a later upload carried it with a
          different {conflicts.length === 1 ? describeDiff(conflicts[0]!) : "name or delivery address"}. Nothing has been
          changed yet.
        </p>
      </div>

      <div className="modal-body-scroll stack">
        {conflicts.map((c) => (
          <div key={c.issueId} className="name-conflict-compare">
            <div className="name-conflict-side">
              <div className="name-conflict-label">On file now</div>
              <div className={`name-conflict-name${c.nameDiffers ? " name-conflict-diff" : ""}`}>{currentName}</div>
              <div className={c.addressDiffers ? "name-conflict-diff" : "muted"}>{currentAddress || "—"}</div>
            </div>
            <div className="name-conflict-side name-conflict-side-new">
              <div className="name-conflict-label">
                From the upload{c.sourceFile ? ` (${c.sourceFile})` : ""}
              </div>
              <div className={`name-conflict-name${c.nameDiffers ? " name-conflict-diff" : ""}`}>
                {prefix}
                {c.incomingName}
              </div>
              <div className={c.addressDiffers ? "name-conflict-diff" : "muted"}>{c.incomingAddress || "—"}</div>
            </div>
            <div className="name-conflict-actions">
              <button
                type="button"
                className="btn"
                disabled={busyId !== null}
                onClick={() => resolve(c.issueId, "KEEP_CURRENT")}
              >
                {busyId === c.issueId ? "Saving…" : "Keep current"}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busyId !== null}
                onClick={() => resolve(c.issueId, "USE_NEW")}
              >
                {busyId === c.issueId ? "Saving…" : "Use the uploaded data"}
              </button>
            </div>
          </div>
        ))}
        <p className="muted" style={{ margin: 0, fontSize: "0.8125rem" }}>
          "Use the uploaded data" replaces only what differs (highlighted above) with the uploaded value. Its dates, hold
          period, status, state and shipment are not changed.
        </p>
        {error && <div className="banner banner-error">{error}</div>}
      </div>

      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button type="button" className="btn" onClick={onClose} disabled={busyId !== null}>
          Decide later
        </button>
      </div>
    </Modal>
  );
}
