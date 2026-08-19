import { useEffect, useState } from "react";
import { api } from "../lib/api";
import StatusBadge from "../components/StatusBadge";

interface Order {
  id: string;
  contract_number: string;
  state: string;
  shipping_recipient_name: string;
  city: string | null;
  sale_entry_date: string;
  hold_days_applied: number;
  eligible_ship_at: string;
  order_status: string;
}

interface OrdersResponse {
  orders: Order[];
  total: number;
  limit: number;
  offset: number;
}

const ORDER_STATUSES = [
  "ON_HOLD",
  "READY_TO_SHIP",
  "BATCHED",
  "LABEL_CREATED",
  "IN_TRANSIT",
  "DELIVERED",
  "HISTORICAL_UNRECONCILED",
  "DELIVERY_EXCEPTION",
  "ADDRESS_CHANGE_REQUIRED",
  "RETURN_TO_SENDER",
  "CANCELED",
];

export default function OrdersPage() {
  const [data, setData] = useState<OrdersResponse | null>(null);
  const [error, setError] = useState(false);
  const [contractNumber, setContractNumber] = useState("");
  const [name, setName] = useState("");
  const [state, setState] = useState("");
  const [status, setStatus] = useState("");

  function load() {
    setError(false);
    const params = new URLSearchParams();
    if (contractNumber) params.set("contract_number", contractNumber);
    if (name) params.set("name", name);
    if (state) params.set("state", state);
    if (status) params.set("order_status", status);
    api
      .get<OrdersResponse>(`/orders?${params.toString()}`)
      .then(setData)
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Orders</h1>
          <p className="ui-label">Search and review every imported order.</p>
        </div>
      </div>

      <div className="card">
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            load();
          }}
        >
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Contract Number</label>
            <input value={contractNumber} onChange={(e) => setContractNumber(e.target.value)} placeholder="e.g. 8473000147284" />
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Name</label>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Recipient / purchaser / beneficiary" />
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>State</label>
            <input value={state} onChange={(e) => setState(e.target.value.toUpperCase())} maxLength={2} style={{ width: "4rem" }} />
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Order status</label>
            <select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">Any</option>
              {ORDER_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s.replaceAll("_", " ")}
                </option>
              ))}
            </select>
          </div>
          <button type="submit" className="btn btn-primary" style={{ alignSelf: "flex-end" }}>
            Search
          </button>
        </form>
      </div>

      <div className="card">
        {error && (
          <div className="error-state">
            Couldn't load orders. <button className="btn" onClick={load}>Retry</button>
          </div>
        )}
        {!data && !error && (
          <div className="stack">
            <div className="skeleton" style={{ height: "2rem" }} />
            <div className="skeleton" style={{ height: "2rem" }} />
            <div className="skeleton" style={{ height: "2rem" }} />
          </div>
        )}
        {data && data.orders.length === 0 && <div className="empty-state">No orders match these filters.</div>}
        {data && data.orders.length > 0 && (
          <>
            <p className="ui-label" style={{ marginBottom: "0.75rem" }}>
              {data.total} order(s)
            </p>
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Contract #</th>
                    <th>Recipient</th>
                    <th>State</th>
                    <th>City</th>
                    <th>Sale Entry</th>
                    <th>Hold Days</th>
                    <th>Eligible Ship</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {data.orders.map((o) => (
                    <tr key={o.id}>
                      <td>{o.contract_number}</td>
                      <td>{o.shipping_recipient_name}</td>
                      <td>{o.state}</td>
                      <td>{o.city ?? "—"}</td>
                      <td>{o.sale_entry_date}</td>
                      <td>{o.hold_days_applied}</td>
                      <td>{o.eligible_ship_at.slice(0, 10)}</td>
                      <td>
                        <StatusBadge status={o.order_status} />
                      </td>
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
