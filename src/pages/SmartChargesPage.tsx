import { useEffect, useState } from "react";
import { api, ApiError } from "../lib/api";

interface SmartChargeRow {
  id: string;
  sort_order: number;
  label: string;
  amount: number | null;
  is_header: number;
  code: string | null;
}

// Standalone page for the fixed fee reference list — split out of
// Shipments Dashboard (was its "Smart Charges" tab) per explicit user
// request. Pure UI move: the backend (worker/routes/smartCharges.ts) and
// how this data feeds the 4 generated reports (worker/lib/
// bulkShippingReport.ts's getProductLinesForCategory, reading directly
// from the smart_charges table by `code`) are both completely
// independent of where this page lives, so nothing else changes — a
// price edited here still shows up on the next "Generate & download
// reports" exactly as before. Rows marked "Report line" (non-null
// `code`) are the real product lines read by the generator — label/
// amount stay editable, but they can't be deleted.
export default function SmartChargesPage() {
  const [rows, setRows] = useState<SmartChargeRow[] | null>(null);
  const [error, setError] = useState(false);
  const [adding, setAdding] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  function load() {
    setError(false);
    api
      .get<SmartChargeRow[]>("/smart-charges")
      .then(setRows)
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
  }, []);

  async function updateRow(id: string, patch: { label?: string; amount?: number | null }) {
    setRows((prev) => (prev ? prev.map((r) => (r.id === id ? { ...r, ...patch } : r)) : prev));
    await api.patch(`/smart-charges/${id}`, patch).catch(() => load());
  }

  async function addRow() {
    setAdding(true);
    try {
      await api.post("/smart-charges", { label: "New item", amount: 0 });
      load();
    } finally {
      setAdding(false);
    }
  }

  async function deleteRow(id: string) {
    setDeleteError(null);
    try {
      await api.delete(`/smart-charges/${id}`);
      setRows((prev) => (prev ? prev.filter((r) => r.id !== id) : prev));
    } catch (err) {
      setDeleteError(err instanceof ApiError ? err.message : "Could not delete this row.");
    }
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Smart Charges</h1>
          <p className="ui-label">
            Fixed fee reference list. Rows marked "Report line" are read directly by the 4 generated reports — label
            and amount stay editable, but they can't be deleted.
          </p>
        </div>
      </div>

      {error && (
        <div className="error-state">
          Couldn't load Smart Charges. <button className="btn" onClick={load}>Retry</button>
        </div>
      )}
      {!rows && !error && (
        <div className="stack">
          <div className="skeleton" style={{ height: "2rem" }} />
          <div className="skeleton" style={{ height: "2rem" }} />
        </div>
      )}

      {rows && (
        <div className="stack">
          {deleteError && <div className="banner banner-error">{deleteError}</div>}
          <table className="data-table">
            <thead>
              <tr>
                <th>Item</th>
                <th>Amount</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>
                    <input
                      defaultValue={r.label}
                      onBlur={(e) => e.target.value.trim() && e.target.value !== r.label && updateRow(r.id, { label: e.target.value.trim() })}
                      style={{
                        width: "16rem",
                        padding: "0.25rem 0.5rem",
                        border: "1px solid var(--color-border)",
                        borderRadius: "var(--radius-md)",
                        fontWeight: r.is_header ? 600 : 400,
                      }}
                    />
                  </td>
                  <td>
                    {!r.is_header && (
                      <input
                        type="number"
                        step="0.01"
                        defaultValue={r.amount ?? ""}
                        onBlur={(e) => {
                          const next = e.target.value === "" ? null : Number(e.target.value);
                          if (next !== r.amount) updateRow(r.id, { amount: next });
                        }}
                        style={{ width: "7rem", padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
                      />
                    )}
                  </td>
                  <td>
                    {r.code ? (
                      <span className="micro-copy">Report line</span>
                    ) : (
                      <button type="button" className="btn btn-danger" onClick={() => deleteRow(r.id)}>
                        Delete
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <button type="button" className="btn" onClick={addRow} disabled={adding} style={{ alignSelf: "flex-start" }}>
            {adding ? "Adding…" : "Add row"}
          </button>
        </div>
      )}
    </div>
  );
}
