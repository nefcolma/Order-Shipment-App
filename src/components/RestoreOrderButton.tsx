import { useState } from "react";
import { api, ApiError } from "../lib/api";
import { RestoreIcon } from "./icons";

/**
 * Undoes either soft-delete variant from DeleteOrderButton (POST
 * /orders/:orderId/restore doesn't care which `kind` it was) — shared by
 * the Deleted Orders page and Shipments' Removed/Cancelled tab (for its
 * soft-cancelled rows specifically) so the two never implement this
 * differently. `iconOnly` swaps the text label for just the icon, for the
 * denser Removed/Cancelled table.
 */
export default function RestoreOrderButton({
  orderId,
  onRestored,
  iconOnly,
}: {
  orderId: string;
  onRestored: () => void;
  iconOnly?: boolean;
}) {
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function restore() {
    setRestoring(true);
    setError(null);
    try {
      await api.post(`/orders/${orderId}/restore`, {});
      onRestored();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not restore this order.");
    } finally {
      setRestoring(false);
    }
  }

  return (
    <div>
      <button
        type="button"
        className="btn btn-primary"
        disabled={restoring}
        onClick={restore}
        title="Restore this order"
        style={iconOnly ? { padding: "0.25rem 0.4rem" } : undefined}
      >
        {iconOnly ? <RestoreIcon /> : restoring ? "Restoring…" : "Restore"}
      </button>
      {error && <div style={{ color: "var(--color-danger)", fontSize: "0.8rem", marginTop: "0.25rem" }}>{error}</div>}
    </div>
  );
}
