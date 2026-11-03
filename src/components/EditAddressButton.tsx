import { useId, useState, type FormEvent } from "react";
import { api, ApiError } from "../lib/api";
import Modal from "./Modal";
import { PencilIcon } from "./icons";
import { formatDateMMDDYYYY } from "../lib/dateFormat";

/** What the address editor needs from a Shipments row (every tab has these fields). */
export interface EditableAddressOrder {
  /** The order's own id (not the shipment's). */
  orderId: string;
  contractNumber: string;
  shipToName: string;
  street: string | null;
  city: string | null;
  state: string;
  zip: string | null;
  /** Reserved in a shipping batch — its report was generated from the old address, so editing waits until the batch is voided. */
  batched: boolean;
  /** The package already went out — the dialog says editing only corrects our record. */
  alreadyShipped: boolean;
  /** When the address was last edited here (the row is highlighted burgundy for it); shown in the pencil's tooltip. */
  editedAt?: string | null;
}

const oneLine = (v: string) => v.replace(/\s+/g, " ").trim();

/**
 * "Ship To Address 1" cell with an edit (pencil) button: opens a dialog to correct the street, city and ZIP after
 * the order is already in the app. A REASON is required and the change goes to the Audit Log (worker/routes/
 * orders.ts, PATCH /:orderId/address). The state is shown but not editable — it sets the hold period.
 *
 * Staff only: the restricted Billing profile and the Smart Access realm get the plain text instead.
 */
export default function EditableAddressCell({ order, onSaved }: { order: EditableAddressOrder; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <span className="row" style={{ flexWrap: "nowrap", gap: "0.35rem" }}>
        <span>{order.street ?? "—"}</span>
        <button
          type="button"
          className="icon-btn"
          disabled={order.batched}
          aria-label={`Edit the delivery address of order ${order.contractNumber}`}
          title={
            order.batched
              ? "Reserved in a shipping batch — void the batch first to change its address."
              : order.editedAt
                ? `Edit the delivery address (already edited on ${formatDateMMDDYYYY(order.editedAt)})`
                : "Edit the delivery address"
          }
          onClick={() => setOpen(true)}
        >
          <PencilIcon />
        </button>
      </span>
      {open && (
        <EditAddressModal
          order={order}
          onClose={() => setOpen(false)}
          onSaved={() => {
            setOpen(false);
            onSaved();
          }}
        />
      )}
    </>
  );
}

function EditAddressModal({ order, onClose, onSaved }: { order: EditableAddressOrder; onClose: () => void; onSaved: () => void }) {
  const formId = useId();
  const titleId = useId();
  const [street, setStreet] = useState(order.street ?? "");
  const [city, setCity] = useState(order.city ?? "");
  const [zip, setZip] = useState(order.zip ?? "");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const changed =
    oneLine(street) !== oneLine(order.street ?? "") || oneLine(city) !== oneLine(order.city ?? "") || oneLine(zip) !== oneLine(order.zip ?? "");
  const complete = oneLine(street) !== "" && oneLine(city) !== "" && oneLine(zip) !== "" && oneLine(reason).length >= 3;
  const onFile = [order.street, order.city, [order.state, order.zip].filter(Boolean).join(" ")].filter((p) => p && p.trim()).join(", ");

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!changed || !complete || saving) return;
    setSaving(true);
    setError(null);
    try {
      await api.patch(`/orders/${order.orderId}/address`, {
        primary_street_address: street,
        city,
        zip,
        reason,
      });
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the address.");
      setSaving(false);
    }
  }

  return (
    <Modal onClose={onClose} labelledBy={titleId} width="34rem" closeDisabled={saving}>
      <div>
        <h2 id={titleId} style={{ fontSize: "1.25rem" }}>
          Edit delivery address
        </h2>
        <p className="ui-label">
          Order {order.contractNumber} · {order.shipToName}
        </p>
      </div>
      <div className="modal-body-scroll">
        <form id={formId} onSubmit={save}>
          {order.alreadyShipped && (
            <div className="banner banner-warning">
              This order has already shipped. Changing the address here only corrects our record — it does not redirect the package.
            </div>
          )}
          <p className="micro-copy" style={{ marginBottom: "var(--space-3)" }}>
            On file: {onFile || "—"}
          </p>
          <div className="field">
            <label htmlFor={`${formId}-street`}>Address 1 (street, with apartment or unit)</label>
            <input id={`${formId}-street`} autoFocus value={street} maxLength={200} onChange={(e) => setStreet(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor={`${formId}-city`}>City</label>
            <input id={`${formId}-city`} value={city} maxLength={100} onChange={(e) => setCity(e.target.value)} />
          </div>
          <div className="row" style={{ alignItems: "flex-start", flexWrap: "nowrap" }}>
            <div className="field" style={{ flex: "0 0 7rem" }}>
              <label htmlFor={`${formId}-state`}>State</label>
              <input id={`${formId}-state`} value={order.state} disabled readOnly />
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor={`${formId}-zip`}>ZIP code</label>
              <input id={`${formId}-zip`} value={zip} maxLength={10} inputMode="numeric" onChange={(e) => setZip(e.target.value)} />
            </div>
          </div>
          <p className="micro-copy" style={{ marginTop: "calc(-1 * var(--space-2))", marginBottom: "var(--space-4)" }}>
            The state can't be changed here — it sets the hold period.
          </p>
          <div className="field">
            <label htmlFor={`${formId}-reason`}>Reason for the change (required)</label>
            <textarea
              id={`${formId}-reason`}
              rows={2}
              value={reason}
              maxLength={500}
              placeholder="For example: the apartment number was wrong in the CET file."
              onChange={(e) => setReason(e.target.value)}
              style={{ resize: "vertical" }}
            />
          </div>
          <p className="micro-copy">This is recorded in the Audit Log with your name, the reason, and the address before and after.</p>
          {error && (
            <div className="banner banner-error" style={{ marginTop: "var(--space-3)", marginBottom: 0 }}>
              {error}
            </div>
          )}
        </form>
      </div>
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button type="button" className="btn" onClick={onClose} disabled={saving}>
          Cancel
        </button>
        <button type="submit" form={formId} className="btn btn-primary" disabled={!changed || !complete || saving}>
          {saving ? "Saving…" : "Save address"}
        </button>
      </div>
    </Modal>
  );
}
