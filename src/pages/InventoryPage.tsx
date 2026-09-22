import { useEffect, useState } from "react";
import { api, ApiError } from "../lib/api";

interface SmartbookStock {
  id: number;
  name: string;
  defaultCode: string | null;
  qtyAvailable: number;
  uomName: string | null;
}

// New, narrow "Inventario" section — per explicit request, shows only the
// on-hand stock for one specific piece ("Smartbook"), read live from Odoo
// (worker/lib/odoo.ts, worker/routes/inventory.ts). Read-only: there's no
// write path anywhere in this integration, and the Odoo credentials never
// leave the Worker — this page only ever receives the stock number itself.
export default function InventoryPage() {
  const [stock, setStock] = useState<SmartbookStock | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  function load() {
    setLoading(true);
    setError(null);
    api
      .get<SmartbookStock>("/inventory/smartbook")
      .then((s) => setStock(s))
      .catch((err) => setError(err instanceof ApiError ? err.message : "Could not load inventory."))
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    load();
  }, []);

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Inventory</h1>
          <p className="ui-label">Live stock on hand, read directly from Odoo.</p>
        </div>
        <button type="button" className="btn" onClick={load} disabled={loading}>
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {error && (
        <div className="error-state">
          {error} <button className="btn" onClick={load}>Retry</button>
        </div>
      )}

      {loading && !stock && !error && <div className="skeleton" style={{ height: "8rem" }} />}

      {stock && (
        <div className="card" style={{ maxWidth: "24rem" }}>
          <p className="ui-label">{stock.name}{stock.defaultCode ? ` · ${stock.defaultCode}` : ""}</p>
          <div style={{ fontSize: "2.5rem", fontWeight: 700, lineHeight: 1.1 }}>
            {stock.qtyAvailable}
            {stock.uomName && (
              <span style={{ fontSize: "1rem", fontWeight: 500, color: "var(--color-text-muted)", marginLeft: "0.5rem" }}>
                {stock.uomName}
              </span>
            )}
          </div>
          <p className="ui-label" style={{ marginTop: "0.5rem" }}>In stock</p>
        </div>
      )}
    </div>
  );
}
