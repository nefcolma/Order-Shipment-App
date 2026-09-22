import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { useAuth } from "../../context/AuthContext";
import RestoreOrderButton from "../../components/RestoreOrderButton";
import PermanentDeleteButton from "../../components/PermanentDeleteButton";

interface DeletedOrder {
  id: string;
  contract_number: string;
  purchaser_name: string | null;
  shipping_recipient_name: string;
  state: string;
  order_status: string;
  deleted_at: string;
  deletedByEmail: string | null;
  deleted_reason: string | null;
}

// Where a soft-deleted order (see worker/routes/orders.ts's POST
// /:orderId/soft-delete) can be found and undone — the reversible
// counterpart to the existing, permanent, ADMIN-only hard delete. A
// deleted order simply disappears from every normal view (For Shipping/
// Shipped/Removed-Cancelled, Dashboard counts, /track) until restored
// here; nothing about it is actually destroyed in the meantime.
export default function DeletedOrdersPage() {
  const { user } = useAuth();
  const [orders, setOrders] = useState<DeletedOrder[] | null>(null);
  const [error, setError] = useState(false);

  function load() {
    setError(false);
    api
      .get<DeletedOrder[]>("/orders/deleted")
      .then(setOrders)
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
  }, []);

  if (error) {
    return (
      <div className="error-state">
        Couldn't load deleted orders. <button className="btn" onClick={load}>Retry</button>
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Deleted Orders</h1>
          <p className="ui-label">
            Orders removed via the Delete button on Shipments — reversible. Nothing here is permanently gone. Cancelled
            orders live in Shipments' own Removed/Cancelled tab instead.
            {orders && ` · Total: ${orders.length}`}
          </p>
        </div>
      </div>

      {!orders ? (
        <div className="skeleton" style={{ height: "8rem" }} />
      ) : orders.length === 0 ? (
        <div className="empty-state">No deleted orders.</div>
      ) : (
        <table className="data-table">
          <thead>
            <tr>
              <th>Order Number</th>
              <th>Bill To Name</th>
              <th>Ship To Name</th>
              <th>State</th>
              <th>Status when deleted</th>
              <th>Deleted at</th>
              <th>Deleted by</th>
              <th>Reason</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => (
              <tr key={o.id}>
                <td>{o.contract_number}</td>
                <td>{o.purchaser_name ?? "—"}</td>
                <td>{o.shipping_recipient_name}</td>
                <td>{o.state}</td>
                <td>{o.order_status}</td>
                <td>{new Date(o.deleted_at).toLocaleString()}</td>
                <td>{o.deletedByEmail ?? "—"}</td>
                <td>{o.deleted_reason ?? "—"}</td>
                <td className="row" style={{ flexWrap: "nowrap", gap: "0.4rem" }}>
                  <RestoreOrderButton orderId={o.id} onRestored={load} />
                  {user?.role === "ADMIN" && <PermanentDeleteButton orderId={o.id} onDeleted={load} />}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
