import { useState } from "react";
import { api, ApiError } from "../lib/api";
import { TrashIcon } from "./icons";

/**
 * The real, permanent DELETE /api/v1/orders/:orderId — ADMIN-only,
 * irreversible, distinct from the reversible soft-delete this same
 * TrashIcon means on the Shipments tables (kept visually different via
 * the danger-red label so the two are never confused at a glance). Meant
 * specifically for the Deleted Orders page, where a row already went
 * through the reversible step — the backend relaxes its usual shipment-
 * presence guard exactly for that already-soft-deleted case (see
 * worker/routes/orders.ts's DELETE /:orderId).
 */
export default function PermanentDeleteButton({ orderId, onDeleted }: { orderId: string; onDeleted: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (!reason.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await api.delete(`/orders/${orderId}`, { reason: reason.trim() });
      setOpen(false);
      onDeleted();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not permanently delete this order.");
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        className="btn btn-danger"
        title="Permanently delete this order — cannot be undone"
        onClick={() => {
          setOpen(true);
          setReason("");
          setError(null);
        }}
      >
        <TrashIcon /> Delete Permanently
      </button>
    );
  }

  return (
    <div
      className="stack"
      style={{ gap: "0.25rem", padding: "0.5rem", border: "1px solid var(--color-danger)", borderRadius: "var(--radius-md)", minWidth: "16rem" }}
    >
      <div style={{ fontSize: "0.8rem", fontWeight: 600, color: "var(--color-danger)" }}>
        This cannot be undone — the order (and its shipment/tracking record, if any) will be permanently erased.
      </div>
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
          {saving ? "Deleting…" : "Delete Permanently"}
        </button>
        <button type="button" className="btn" onClick={() => setOpen(false)} disabled={saving}>
          Back
        </button>
      </div>
    </div>
  );
}
