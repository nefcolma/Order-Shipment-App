import { useState, type ReactNode } from "react";
import Modal from "./Modal";

/**
 * A small "are you sure" dialog, optionally asking for a reason (required when
 * `reasonLabel` is given). Used by Billing for the steps that can't be undone
 * with one click: issuing an invoice, discarding a draft, rebuilding, voiding.
 */
export default function ConfirmModal({
  title,
  children,
  confirmLabel,
  danger = false,
  reasonLabel,
  busy = false,
  error,
  onConfirm,
  onClose,
}: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  /** When set, a reason box is shown and must be filled in before confirming. */
  reasonLabel?: string;
  busy?: boolean;
  error?: string | null;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  const needsReason = reasonLabel !== undefined;
  const canConfirm = !busy && (!needsReason || reason.trim().length > 0);

  return (
    <Modal onClose={onClose} labelledBy="confirm-title" width="30rem" closeDisabled={busy}>
      <div className="stack">
        <h2 id="confirm-title" style={{ margin: 0 }}>
          {title}
        </h2>
        <div>{children}</div>
        {needsReason && (
          <div className="field" style={{ marginBottom: 0 }}>
            <label>{reasonLabel}</label>
            <input autoFocus value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
        )}
        {error && <div className="banner banner-error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className={danger ? "btn btn-danger" : "btn btn-primary"}
            disabled={!canConfirm}
            onClick={() => onConfirm(reason.trim())}
          >
            {busy ? "Working…" : confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}
