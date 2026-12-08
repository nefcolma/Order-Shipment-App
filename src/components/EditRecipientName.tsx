import { useId, useState, type FormEvent } from "react";
import { useLegendCollapsed } from "./TableLegends";
import { api, ApiError } from "../lib/api";
import Modal from "./Modal";
import { PencilIcon } from "./icons";
import { formatDateMMDDYYYY } from "../lib/dateFormat";

/** What the name editor needs from a Shipments row (every tab has these fields). */
export interface EditableNameOrder {
  /** The order's own id (not the shipment's). */
  orderId: string;
  contractNumber: string;
  /** The stored `shipping_recipient_name`, without the Legacy_ prefix — what the box starts with. */
  recipientName: string;
  isLegacy: boolean;
  /** Reserved in a shipping batch — its report was generated with the old name, so editing waits until the batch is voided. */
  batched: boolean;
  /** The package already went out — the dialog says the label already bought still shows the old name. */
  alreadyShipped: boolean;
  /** When the name was last edited here (shown in the pencil's tooltip). */
  editedAt?: string | null;
}

const oneLine = (v: string) => v.replace(/\s+/g, " ").trim();
const withoutLegacyPrefix = (v: string) => oneLine(v).replace(/^legacy_\s*/i, "").trim();

/**
 * Pencil next to "Ship To - Name": opens a dialog to change who the package is addressed to, after the order is
 * already in the app (a customer can ask Logistics for it). A REASON is required and the change goes to the Audit
 * Log (worker/routes/orders.ts, PATCH /:orderId/recipient-name). Afterwards the row carries the "Check label name" tag.
 *
 * Staff only: the restricted Billing profile and the Smart Access realm don't get the pencil.
 */
export function EditRecipientNameButton({ order, onSaved }: { order: EditableNameOrder; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="icon-btn"
        disabled={order.batched}
        aria-label={`Edit the recipient name of order ${order.contractNumber}`}
        title={
          order.batched
            ? "Reserved in a shipping batch — void the batch first to change its name."
            : order.editedAt
              ? `Edit the recipient name (already edited on ${formatDateMMDDYYYY(order.editedAt)})`
              : "Edit the recipient name"
        }
        onClick={() => setOpen(true)}
      >
        <PencilIcon />
      </button>
      {open && (
        <EditRecipientNameModal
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

function EditRecipientNameModal({ order, onClose, onSaved }: { order: EditableNameOrder; onClose: () => void; onSaved: () => void }) {
  const formId = useId();
  const titleId = useId();
  const [name, setName] = useState(order.recipientName);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const typed = withoutLegacyPrefix(name);
  const changed = typed !== "" && typed !== oneLine(order.recipientName);
  const complete = typed !== "" && oneLine(reason).length >= 3;
  const prefix = order.isLegacy ? "Legacy_" : "";

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!changed || !complete || saving) return;
    setSaving(true);
    setError(null);
    try {
      await api.patch(`/orders/${order.orderId}/recipient-name`, { name, reason });
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the name.");
      setSaving(false);
    }
  }

  return (
    <Modal onClose={onClose} labelledBy={titleId} width="32rem" closeDisabled={saving}>
      <div>
        <h2 id={titleId} style={{ fontSize: "1.25rem" }}>
          Edit recipient name
        </h2>
        <p className="ui-label">Order {order.contractNumber}</p>
      </div>
      <div className="modal-body-scroll">
        <form id={formId} onSubmit={save}>
          <div className="banner banner-warning">
            {order.alreadyShipped
              ? "This order has already shipped. Changing the name here only corrects our record — the label already bought still shows the old name."
              : "After saving, check that the shipping label carries the new name. A label bought before this change still shows the old one."}
          </div>
          <p className="micro-copy" style={{ marginBottom: "var(--space-3)" }}>
            On file: {prefix}
            {order.recipientName || "—"}
          </p>
          <div className="field">
            <label htmlFor={`${formId}-name`}>Ship To - Name</label>
            <input id={`${formId}-name`} autoFocus value={name} maxLength={150} onChange={(e) => setName(e.target.value)} />
          </div>
          {order.isLegacy && (
            <p className="micro-copy" style={{ marginTop: "calc(-1 * var(--space-2))", marginBottom: "var(--space-4)" }}>
              Legacy order — the "Legacy_" prefix is added automatically on screen and on the reports; don't type it.
            </p>
          )}
          <div className="field">
            <label htmlFor={`${formId}-reason`}>Reason for the change (required)</label>
            <textarea
              id={`${formId}-reason`}
              rows={2}
              value={reason}
              maxLength={500}
              placeholder="For example: the customer asked to ship it to her son."
              onChange={(e) => setReason(e.target.value)}
              style={{ resize: "vertical" }}
            />
          </div>
          <p className="micro-copy">This is recorded in the Audit Log with your name, the reason, and the name before and after.</p>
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
          {saving ? "Saving…" : "Save name"}
        </button>
      </div>
    </Modal>
  );
}

/**
 * Small tag under the name of a row whose recipient name was edited in the app: Logistics must check that the
 * shipping label shows the new name. Shared with the read-only Smart Access mirror.
 */
export function CheckLabelNameTag({ editedAt }: { editedAt: string | null | undefined }) {
  if (!editedAt) return null;
  return (
    <div>
      <span
        className="label-check-tag"
        title={`Recipient name changed on ${formatDateMMDDYYYY(editedAt)} — check that the shipping label shows this name.`}
      >
        Check label name
      </span>
    </div>
  );
}

/** Explains the "Check label name" tag; rendered only when a row on screen carries it. */
export function CheckLabelNameLegend({ show }: { show: boolean }) {
  const collapsed = useLegendCollapsed();
  if (!show) return null;
  return (
    <div className="table-legend">
      <span className="label-check-tag" aria-hidden="true">
        Check label name
      </span>
      {!collapsed && (
        <span>
          The recipient name was changed after the order was loaded. Before shipping, make sure the shipping label shows
          the new name — a label bought before the change still has the old one.
        </span>
      )}
    </div>
  );
}
