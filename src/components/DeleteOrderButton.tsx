import { useState } from "react";
import { api, ApiError } from "../lib/api";
import { TrashIcon, CancelIcon } from "./icons";

type Kind = "DELETED" | "CANCELLED";

const KIND_COPY: Record<Kind, { icon: typeof TrashIcon; verb: string; verbing: string; idleTooltip: string; destination: string }> = {
  DELETED: {
    icon: TrashIcon,
    verb: "Delete",
    verbing: "Deleting…",
    idleTooltip: "Delete this order (reversible — restore it later from Deleted Orders)",
    destination: "Deleted Orders",
  },
  CANCELLED: {
    icon: CancelIcon,
    verb: "Cancel",
    verbing: "Cancelling…",
    idleTooltip: "Cancel this order (reversible — restore it later from the Removed/Cancelled tab)",
    destination: "Removed/Cancelled",
  },
};

/**
 * Reversible "soft delete" trigger — same inline reason + Confirm/Cancel
 * interaction already used by ForShippingStatusCell's Hold/Release
 * dropdown, reused here rather than a native `confirm()` popup so the
 * required reason is actually captured, not just a yes/no click. Shared
 * across every Shipments Dashboard table (For Shipping/Shipped/Removed-
 * Cancelled) — none of them build their own copy of this flow.
 *
 * `kind` picks which of the two reversible variants this button is:
 * "DELETED" (hidden everywhere, restorable from Deleted Orders) or
 * "CANCELLED" (same underlying mechanism, but surfaces in Shipments' own
 * existing Removed/Cancelled tab instead — per explicit user instruction
 * not to invent a second, separately-implemented "cancelled" concept).
 */
export default function DeleteOrderButton({
  orderId,
  onDeleted,
  disabledReason,
  kind = "DELETED",
}: {
  orderId: string;
  onDeleted: () => void;
  /** e.g. "void the batch first" — when set, renders a disabled button with this as its tooltip instead of opening the confirm flow. */
  disabledReason?: string;
  kind?: Kind;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copy = KIND_COPY[kind];
  const Icon = copy.icon;

  async function confirm() {
    if (!reason.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await api.post(`/orders/${orderId}/soft-delete`, { reason: reason.trim(), kind });
      setOpen(false);
      onDeleted();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : `Could not ${copy.verb.toLowerCase()} this order.`);
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        className="btn"
        disabled={!!disabledReason}
        title={disabledReason ?? copy.idleTooltip}
        onClick={() => {
          setOpen(true);
          setReason("");
          setError(null);
        }}
        style={{ padding: "0.25rem 0.4rem" }}
      >
        <Icon />
      </button>
    );
  }

  return (
    <div
      className="stack"
      style={{ gap: "0.25rem", padding: "0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", minWidth: "14rem" }}
    >
      <input
        autoFocus
        placeholder="Reason (required)"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        style={{ padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
      />
      {error && <div style={{ color: "var(--color-danger)", fontSize: "0.8rem" }}>{error}</div>}
      <div className="row" style={{ gap: "0.35rem" }}>
        <button type="button" className="btn btn-danger" disabled={saving || !reason.trim()} onClick={confirm}>
          {saving ? copy.verbing : copy.verb}
        </button>
        {/* Labeled "Back" rather than "Cancel" — when kind is itself
            "CANCELLED", the confirm button already says "Cancel", and
            having two differently-meaning buttons both say that would be
            genuinely confusing. */}
        <button type="button" className="btn" onClick={() => setOpen(false)} disabled={saving}>
          Back
        </button>
      </div>
    </div>
  );
}
