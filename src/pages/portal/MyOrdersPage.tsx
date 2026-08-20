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
      setLinkError(err instanceof ApiError && err.status === 404 ? "No encontramos ningún pedido con ese número." : "Ocurrió un error. Intenta de nuevo.");
    } finally {
      setLinking(false);
    }
  }

  return (
    <div className="stack">
      <div>
        <h1>Mis compras</h1>
        <p className="ui-label">Todos los pedidos vinculados a tu cuenta.</p>
      </div>

      <div className="card">
        <form onSubmit={handleLink} className="row">
          <div className="field" style={{ flex: 1, minWidth: "14rem", marginBottom: 0 }}>
            <label htmlFor="link-contract-number">Agregar pedido por número de orden</label>
            <input id="link-contract-number" value={contractNumber} onChange={(e) => setContractNumber(e.target.value)} placeholder="Ej. 8476000152840" />
          </div>
          <button type="submit" className="btn btn-primary" disabled={linking} style={{ alignSelf: "flex-end" }}>
            {linking ? "Agregando…" : "Agregar"}
          </button>
        </form>
        {linkError && <div className="banner banner-error" style={{ marginTop: "1rem" }}>{linkError}</div>}
      </div>

      <div className="card">
        {error && (
          <div className="error-state">
            No pudimos cargar tus pedidos. <button className="btn" onClick={load}>Reintentar</button>
          </div>
        )}
        {!orders && !error && (
          <div className="stack">
            <div className="skeleton" style={{ height: "2rem" }} />
            <div className="skeleton" style={{ height: "2rem" }} />
          </div>
        )}
        {orders && orders.length === 0 && <div className="empty-state">Todavía no tienes pedidos vinculados.</div>}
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
                  <div style={{ fontWeight: 500 }}>Orden {o.contractNumber}</div>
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
