import { useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { api, ApiError } from "../../lib/api";

interface TrackResult {
  contractNumber: string;
  state: string;
  city: string | null;
  stage: "BEFORE" | "DURING" | "AFTER";
  friendlyStatus: string;
  carrier: string | null;
  trackingNumber: string | null;
}

interface LookupOutcome {
  orderNumber: string;
  result: TrackResult | null;
  error: string | null;
}

const MAX_ORDER_NUMBERS = 10;

function parseOrderNumbers(raw: string): string[] {
  const all = raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set(all));
}

// Replaces the old login/registration-based "My Orders" portal — per
// explicit user decision, this stays fully anonymous (no accounts, no
// self-cancel) and now supports looking up several orders at once instead
// of just one. Each Order Number is looked up independently against the
// same public GET /track/:contractNumber endpoint, so a typo in one
// doesn't block the rest.
export default function TrackPage() {
  const [params] = useSearchParams();
  const [input, setInput] = useState(params.get("contract_number") ?? "");
  const [outcomes, setOutcomes] = useState<LookupOutcome[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [truncatedCount, setTruncatedCount] = useState(0);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const allEntered = parseOrderNumbers(input);
    const orderNumbers = allEntered.slice(0, MAX_ORDER_NUMBERS);
    if (orderNumbers.length === 0) return;

    setTruncatedCount(allEntered.length - orderNumbers.length);
    setLoading(true);
    setOutcomes(null);

    const results = await Promise.all(
      orderNumbers.map(async (orderNumber): Promise<LookupOutcome> => {
        try {
          const result = await api.get<TrackResult>(`/track/${encodeURIComponent(orderNumber)}`);
          return { orderNumber, result, error: null };
        } catch (err) {
          return {
            orderNumber,
            result: null,
            error:
              err instanceof ApiError && err.status === 404
                ? "We couldn't find an order with that number."
                : "Something went wrong looking this one up.",
          };
        }
      }),
    );

    setOutcomes(results);
    setLoading(false);
  }

  return (
    <div className="stack">
      <div>
        <h1>Track your order</h1>
        <p className="ui-label">
          Enter an Order Number, or up to {MAX_ORDER_NUMBERS} — one per line, or separated by commas.
        </p>
      </div>

      <div className="card stack">
        <form onSubmit={handleSubmit} className="stack">
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="order-numbers">Order Number(s)</label>
            <textarea
              id="order-numbers"
              required
              autoFocus
              rows={3}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={"e.g. 8476000152840\n8476000152841"}
              style={{
                width: "100%",
                padding: "0.5rem",
                border: "1px solid var(--color-border)",
                borderRadius: "var(--radius-md)",
                fontFamily: "inherit",
              }}
            />
          </div>
          <button type="submit" className="btn btn-primary" disabled={loading} style={{ alignSelf: "flex-start" }}>
            {loading ? "Searching…" : "Search"}
          </button>
        </form>
        {truncatedCount > 0 && (
          <div className="banner banner-warning">
            Only the first {MAX_ORDER_NUMBERS} Order Numbers were searched — {truncatedCount} more were left out.
          </div>
        )}
      </div>

      {outcomes && (
        <div className="stack">
          {outcomes.map((o) => (
            <div key={o.orderNumber} className="card stack">
              {o.result ? (
                <>
                  <div>
                    <p className="ui-label">Order {o.result.contractNumber}</p>
                    <h2>{o.result.friendlyStatus}</h2>
                    {(o.result.city || o.result.state) && (
                      <p className="ui-label">Destination: {[o.result.city, o.result.state].filter(Boolean).join(", ")}</p>
                    )}
                  </div>
                  {o.result.trackingNumber && (
                    <p className="ui-label">
                      {o.result.carrier ?? "Carrier"} · Tracking: {o.result.trackingNumber}
                    </p>
                  )}
                </>
              ) : (
                <div className="banner banner-error">
                  Order {o.orderNumber}: {o.error}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
