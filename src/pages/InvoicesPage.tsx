import { useEffect, useState } from "react";
import { api, ApiError } from "../lib/api";
import StatusBadge from "../components/StatusBadge";
import { formatDateMMDDYYYY } from "../lib/dateFormat";

interface Invoice {
  id: string;
  invoice_number: string;
  contract_number: string | null;
  order_id: string | null;
  invoice_date: string | null;
  amount: number | null;
  match_confidence: "CONFIRMED" | "SUGGESTED" | "UNMATCHED" | null;
  // Null whenever contract_number doesn't resolve to a real order yet
  // (UNMATCHED, or a SUGGESTED value nobody's confirmed) — same shape as
  // contract_number itself already having that possibility.
  matchedOrderName: string | null;
}

interface SyncResult {
  checked: number;
  created: number;
  updated: number;
  needsReview: number;
  orderLinks: number;
  flaggedYes: number;
  pageLimitReached: boolean;
}

// Matched-order confidence, not a payment status — kept visually separate
// from Odoo's own payment_state so the two ideas ("is this the right
// order?" vs "has this been paid?") never look like the same kind of flag.
function MatchBadge({ confidence }: { confidence: Invoice["match_confidence"] }) {
  if (confidence === "CONFIRMED") return <span className="badge badge-ready">Confirmed</span>;
  if (confidence === "SUGGESTED") return <span className="badge badge-hold">Suggested — confirm?</span>;
  return <span className="badge badge-exception">Needs review</span>;
}

// Click-to-edit Contract Number, same inline pattern as
// EditableExpectedShipDate (src/pages/ShipmentsDashboardPage.tsx) — the
// one place any match (Tier 1, Tier 2, or a past manual edit) can always
// be corrected. Never locked, per explicit 2026-09-03 request.
function EditableContractNumber({ invoice, onChanged }: { invoice: Invoice; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    setSaving(true);
    setError(null);
    try {
      await api.patch(`/invoices/${invoice.id}`, { contract_number: value.trim() });
      setOpen(false);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not update this invoice.");
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        className="btn"
        title="Click to set or correct the matched Contract Number"
        onClick={() => {
          setOpen(true);
          setValue(invoice.contract_number ?? "");
          setError(null);
        }}
      >
        {invoice.contract_number
          ? invoice.matchedOrderName
            ? `${invoice.contract_number} — ${invoice.matchedOrderName}`
            : invoice.contract_number
          : "Add Contract Number"}
      </button>
    );
  }

  return (
    <div className="stack" style={{ gap: "0.25rem" }}>
      <input
        autoFocus
        placeholder="Contract Number (blank to clear)"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        style={{ padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
      />
      {error && <div style={{ color: "var(--color-danger)", fontSize: "0.8rem" }}>{error}</div>}
      <div className="row" style={{ gap: "0.35rem" }}>
        <button type="button" className="btn btn-primary" disabled={saving} onClick={confirm}>
          {saving ? "Saving…" : "Confirm"}
        </button>
        <button type="button" className="btn" onClick={() => setOpen(false)} disabled={saving}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// Milestone 7.1/7.2: this app's own "Smart Orders" invoices, synced
// read-only from Odoo (worker/lib/odoo.ts, worker/routes/invoices.ts) —
// never the ~62,000 unrelated general-retail invoices sharing the same
// Odoo account. Staff-only; not mirrored to Smart Access (financial data
// is out of scope for that read-only shared-password realm, same as Hold
// Rules/Users/Audit Log).
export default function InvoicesPage() {
  const [invoices, setInvoices] = useState<Invoice[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<SyncResult | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncWait, setSyncWait] = useState<string | null>(null); // "Odoo was just checked…" legend

  function load() {
    setLoadError(false);
    api
      .get<Invoice[]>("/invoices")
      .then(setInvoices)
      .catch(() => setLoadError(true));
  }

  useEffect(() => {
    load();
  }, []);

  async function sync() {
    setSyncing(true);
    setSyncError(null);
    setSyncWait(null);
    setSyncResult(null);
    try {
      const result = await api.post<SyncResult>("/invoices/sync");
      setSyncResult(result);
      load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) setSyncWait(err.message);
      else setSyncError(err instanceof ApiError ? err.message : "Could not sync invoices from Odoo.");
    } finally {
      setSyncing(false);
    }
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Invoices</h1>
          <p className="ui-label">This business's own invoices, synced read-only from Odoo.</p>
        </div>
        <button type="button" className="btn btn-primary" onClick={sync} disabled={syncing}>
          {syncing ? "Syncing…" : "Sync now"}
        </button>
      </div>

      {syncResult && (
        <div className="banner banner-success">
          Checked {syncResult.checked} invoice(s) — {syncResult.created} new, {syncResult.updated} updated,{" "}
          {syncResult.needsReview} need manual review.
          {" "}
          {syncResult.orderLinks} order(s) linked to their invoice; Invoice set to Yes on {syncResult.flaggedYes} order(s).
          {syncResult.pageLimitReached && " (Stopped at the page limit — some invoices may not have been checked.)"}
        </div>
      )}
      {syncWait && <div className="banner banner-warning">{syncWait}</div>}
      {syncError && <div className="error-state">{syncError}</div>}

      {loadError && (
        <div className="error-state">
          Couldn't load invoices. <button className="btn" onClick={load}>Retry</button>
        </div>
      )}
      {!invoices && !loadError && <div className="skeleton" style={{ height: "12rem" }} />}
      {invoices && invoices.length === 0 && (
        <div className="empty-state">No invoices yet — click "Sync now" to pull them from Odoo.</div>
      )}

      {invoices && invoices.length > 0 && (
        <div className="card" style={{ padding: 0 }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Invoice Number</th>
                <th>Date</th>
                <th>Amount</th>
                <th>Matched Order</th>
                <th>Match Status</th>
              </tr>
            </thead>
            <tbody>
              {invoices.map((inv) => (
                <tr key={inv.id}>
                  <td>{inv.invoice_number}</td>
                  <td>{inv.invoice_date ? formatDateMMDDYYYY(inv.invoice_date) : "—"}</td>
                  <td>{inv.amount != null ? `$${inv.amount.toFixed(2)}` : "—"}</td>
                  <td><EditableContractNumber invoice={inv} onChanged={load} /></td>
                  <td><MatchBadge confidence={inv.match_confidence} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
