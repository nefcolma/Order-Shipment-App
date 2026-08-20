import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { api, ApiError } from "../../lib/api";

interface CustomerOrderSummary {
  id: string;
  contractNumber: string;
  shippingRecipientName: string;
  city: string | null;
  state: string;
  stage: "BEFORE" | "DURING" | "AFTER";
  friendlyStatus: string;
}

const STAGE_BADGE_CLASS: Record<CustomerOrderSummary["stage"], string> = {
  BEFORE: "badge-hold",
  DURING: "badge-transit",
  AFTER: "badge-ready",
};

export default function MyOrdersPage() {
  const [orders, setOrders] = useState<CustomerOrderSummary[] | null>(null);
  const [error, setError] = useState(false);
  const [contractNumber, setContractNumber] = useState("");
  const [linkError, setLinkError] = useState<string | null>(null);
  const [linking, setLinking] = useState(false);

  function load() {
    setError(false);
    api
      .get<CustomerOrderSummary[]>("/customer/orders")
      .then(setOrders)
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
  }, []);

  async function handleLink(e: FormEvent) {
    e.preventDefault();
    const trimmed = contractNumber.trim();
    if (!trimmed) return;
    setLinking(true);
    setLinkError(null);
    try {
      await api.post("/customer/orders/link", { contract_number: trimmed });
      setContractNumber("");
      load();
    } catch (err) {
      setLinkError(err instanceof ApiError && err.status === 404 ? "We couldn't find an order with that number." : "Something went wrong. Please try again.");
    } finally {
      setLinking(false);
    }
  }

  return (
    <div className="stack">
      <div>
        <h1>My Orders</h1>
        <p className="ui-label">All orders linked to your account.</p>
      </div>

      <div className="card">
        <form onSubmit={handleLink} className="row">
          <div className="field" style={{ flex: 1, minWidth: "14rem", marginBottom: 0 }}>
            <label htmlFor="link-contract-number">Add an order by Order Number</label>
            <input id="link-contract-number" value={contractNumber} onChange={(e) => setContractNumber(e.target.value)} placeholder="e.g. 8476000152840" />
          </div>
          <button type="submit" className="btn btn-primary" disabled={linking} style={{ alignSelf: "flex-end" }}>
            {linking ? "Adding…" : "Add"}
          </button>
        </form>
        {linkError && <div className="banner banner-error" style={{ marginTop: "1rem" }}>{linkError}</div>}
      </div>

      <div className="card">
        {error && (
          <div className="error-state">
            We couldn't load your orders. <button className="btn" onClick={load}>Retry</button>
          </div>
        )}
        {!orders && !error && (
          <div className="stack">
            <div className="skeleton" style={{ height: "2rem" }} />
            <div className="skeleton" style={{ height: "2rem" }} />
          </div>
        )}
        {orders && orders.length === 0 && <div className="empty-state">You don't have any linked orders yet.</div>}
        {orders && orders.length > 0 && (
          <div className="stack">
            {orders.map((o) => (
              <Link
                key={o.id}
                to={`/portal/orders/${o.id}`}
                className="row"
                style={{
                  justifyContent: "space-between",
                  padding: "0.75rem 1rem",
                  border: "1px solid var(--color-border)",
                  borderRadius: "var(--radius-md)",
                  textDecoration: "none",
                  color: "var(--color-text)",
                }}
              >
                <div>
                  <div style={{ fontWeight: 500 }}>Order {o.contractNumber}</div>
                  <div className="ui-label">{o.shippingRecipientName}{o.city ? ` · ${o.city}, ${o.state}` : ""}</div>
                </div>
                <span className={`badge ${STAGE_BADGE_CLASS[o.stage]}`}>{o.friendlyStatus}</span>
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
