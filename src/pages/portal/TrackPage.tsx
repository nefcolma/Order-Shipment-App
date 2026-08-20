import { useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, ApiError } from "../../lib/api";
import { useCustomerAuth } from "../../context/CustomerAuthContext";

interface TrackResult {
  contractNumber: string;
  state: string;
  city: string | null;
  stage: "BEFORE" | "DURING" | "AFTER";
  friendlyStatus: string;
  carrier: string | null;
  trackingNumber: string | null;
}

export default function TrackPage() {
  const { customer } = useCustomerAuth();
  const [params] = useSearchParams();
  const [contractNumber, setContractNumber] = useState(params.get("contract_number") ?? "");
  const [result, setResult] = useState<TrackResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = contractNumber.trim();
    if (!trimmed) return;
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const res = await api.get<TrackResult>(`/track/${encodeURIComponent(trimmed)}`);
      setResult(res);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 404 ? "We couldn't find an order with that number." : "Something went wrong. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="stack">
      <div>
        <h1>Track your order</h1>
        <p className="ui-label">Enter your Order Number to see its status.</p>
      </div>

      <div className="card">
        <form onSubmit={handleSubmit} className="row">
          <div className="field" style={{ flex: 1, minWidth: "14rem", marginBottom: 0 }}>
            <label htmlFor="contract-number">Order Number</label>
            <input
              id="contract-number"
              required
              autoFocus
              value={contractNumber}
              onChange={(e) => setContractNumber(e.target.value)}
              placeholder="e.g. 8476000152840"
            />
          </div>
          <button type="submit" className="btn btn-primary" disabled={loading} style={{ alignSelf: "flex-end" }}>
            {loading ? "Searching…" : "Search"}
          </button>
        </form>
        {error && <div className="banner banner-error" style={{ marginTop: "1rem" }}>{error}</div>}
      </div>

      {result && (
        <div className="card stack">
          <div>
            <p className="ui-label">Order {result.contractNumber}</p>
            <h2>{result.friendlyStatus}</h2>
            {(result.city || result.state) && (
              <p className="ui-label">
                Destination: {[result.city, result.state].filter(Boolean).join(", ")}
              </p>
            )}
          </div>

          {result.trackingNumber && (
            <p className="ui-label">
              {result.carrier ?? "Carrier"} · Tracking: {result.trackingNumber}
            </p>
          )}

          {!customer && (
            <div className="banner banner-warning">
              Sign in or register to see more options for your order.
              <div className="row" style={{ marginTop: "0.75rem" }}>
                <Link to="/portal/login" className="btn">
                  Sign in
                </Link>
                <Link to={`/portal/register?contract_number=${encodeURIComponent(result.contractNumber)}`} className="btn btn-primary">
                  Register
                </Link>
              </div>
            </div>
          )}

          {customer && (
            <Link to="/portal" className="btn btn-primary">
              View in My Orders
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
