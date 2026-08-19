import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, ApiError } from "../lib/api";

interface QueueOrder {
  id: string;
  contract_number: string;
  state: string;
  shipping_recipient_name: string;
  city: string | null;
  eligible_ship_at: string;
}

export default function ShipQueuePage() {
  const [orders, setOrders] = useState<QueueOrder[] | null>(null);
  const [error, setError] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const navigate = useNavigate();

  function load() {
    setError(false);
    api
      .get<QueueOrder[]>("/ship-queue")
      .then(setOrders)
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
  }, []);

  async function handleGenerate() {
    setGenerating(true);
    setGenerateError(null);
    try {
      const batch = await api.post<{ id: string }>("/shipping-batches", {
        idempotency_key: `ui-${Date.now()}`,
      });
      navigate(`/shipping-batches?highlight=${batch.id}`);
    } catch (err) {
      setGenerateError(err instanceof ApiError ? err.message : "Could not generate the batch.");
    } finally {
      setGenerating(false);
    }
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Ship Queue</h1>
          <p className="ui-label">Orders that are eligible to ship and not yet in a batch.</p>
        </div>
        <button type="button" className="btn btn-primary" onClick={handleGenerate} disabled={generating || !orders?.length}>
          {generating ? "Generating…" : "Generate Today's Orders"}
        </button>
      </div>

      {generateError && <div className="banner banner-error">{generateError}</div>}

      <div className="card">
        {error && (
          <div className="error-state">
            Couldn't load the ship queue. <button className="btn" onClick={load}>Retry</button>
          </div>
        )}
        {!orders && !error && (
          <div className="stack">
            <div className="skeleton" style={{ height: "2rem" }} />
            <div className="skeleton" style={{ height: "2rem" }} />
          </div>
        )}
        {orders && orders.length === 0 && <div className="empty-state">Nothing waiting to ship right now.</div>}
        {orders && orders.length > 0 && (
          <>
            <p className="ui-label" style={{ marginBottom: "0.75rem" }}>
              {orders.length} order(s) ready
            </p>
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Contract #</th>
                    <th>Recipient</th>
                    <th>State</th>
                    <th>City</th>
                    <th>Eligible Since</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((o) => (
                    <tr key={o.id}>
                      <td>{o.contract_number}</td>
                      <td>{o.shipping_recipient_name}</td>
                      <td>{o.state}</td>
                      <td>{o.city ?? "—"}</td>
                      <td>{new Date(o.eligible_ship_at).toLocaleDateString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
