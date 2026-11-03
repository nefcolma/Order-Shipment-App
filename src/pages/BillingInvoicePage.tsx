import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, ApiError } from "../lib/api";
import { formatDateMMDDYYYY } from "../lib/dateFormat";
import ConfirmModal from "../components/ConfirmModal";
import { StatusPill, formatMoney, type InvoiceSummary } from "./BillingPage";

interface Line {
  kind: string;
  description: string;
  productLabel: string | null;
  quantity: number;
  unitPrice: number;
  amount: number;
  orderId: string | null;
}

interface Preset {
  key: string;
  label: string;
  description: string;
  unitPrice: number;
  kind: string;
}

interface Detail extends InvoiceSummary {
  notes: string | null;
  lines: Line[];
  orders: { orderId: string; contractNumber: string }[];
  /** Draft only: orders on it that are now marked Invoice = Yes (a stale draft can't be issued). */
  staleOrders: string[];
  staleMessage: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  document: { seller: { name: string; lines: string[] }; customerAddressLines: string[]; paymentAccount: string; paymentTerms: string; footer: string };
  presets: Preset[];
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const lineAmount = (l: { quantity: number; unitPrice: number }) => round2(l.quantity * l.unitPrice);

function addDays(dateKey: string, days: number): string {
  const d = new Date(`${dateKey}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

type Dialog = null | "issue" | "discard" | "rebuild" | "void";

export default function BillingInvoicePage() {
  const { invoiceId } = useParams<{ invoiceId: string }>();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const backTo = `/billing${params.get("week") ? `?week=${params.get("week")}` : ""}`;

  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [invoiceDate, setInvoiceDate] = useState("");
  const [notes, setNotes] = useState("");
  const [presetKey, setPresetKey] = useState("");
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "success" | "error" | "warning"; text: string } | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!invoiceId) return;
    setError(null);
    api
      .get<Detail>(`/billing/invoices/${invoiceId}`)
      .then((d) => {
        setDetail(d);
        setLines(d.lines);
        setInvoiceDate(d.invoiceDate);
        setNotes(d.notes ?? "");
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : "Couldn't load this invoice."));
  }, [invoiceId]);

  useEffect(() => {
    load();
  }, [load]);

  const editable = detail?.status === "DRAFT";
  const total = useMemo(() => round2(lines.reduce((sum, l) => sum + lineAmount(l), 0)), [lines]);
  const dirty = useMemo(() => {
    if (!detail) return false;
    return (
      JSON.stringify(lines.map((l) => [l.kind, l.description, l.productLabel, l.quantity, l.unitPrice, l.orderId])) !==
        JSON.stringify(detail.lines.map((l) => [l.kind, l.description, l.productLabel, l.quantity, l.unitPrice, l.orderId])) ||
      invoiceDate !== detail.invoiceDate ||
      notes !== (detail.notes ?? "")
    );
  }, [lines, invoiceDate, notes, detail]);

  function updateLine(index: number, patch: Partial<Line>) {
    setLines((prev) => prev.map((l, i) => (i === index ? { ...l, ...patch } : l)));
  }

  function addPreset() {
    const preset = detail?.presets.find((p) => p.key === presetKey);
    if (!preset) return;
    setLines((prev) => [
      ...prev,
      { kind: preset.kind, description: preset.description, productLabel: preset.label, quantity: 1, unitPrice: preset.unitPrice, amount: preset.unitPrice, orderId: null },
    ]);
    setPresetKey("");
  }

  function addCustomLine() {
    setLines((prev) => [...prev, { kind: "MANUAL", description: "", productLabel: null, quantity: 1, unitPrice: 0, amount: 0, orderId: null }]);
  }

  async function save(): Promise<boolean> {
    if (!detail) return false;
    setBusy(true);
    setMessage(null);
    try {
      await api.patch(`/billing/invoices/${detail.id}`, {
        lines: lines.map((l) => ({ ...l, amount: lineAmount(l) })),
        invoice_date: invoiceDate,
        notes,
      });
      await load();
      setMessage({ kind: "success", text: "Saved." });
      return true;
    } catch (err) {
      setMessage({ kind: "error", text: err instanceof ApiError ? err.message : "Could not save." });
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function runDialog(reason: string) {
    if (!detail || !dialog) return;
    setBusy(true);
    setDialogError(null);
    try {
      if (dialog === "issue") {
        if (dirty && !(await save())) {
          setDialog(null);
          return;
        }
        const res = await api.post<{ invoiceNumber: string }>(`/billing/invoices/${detail.id}/issue`);
        setMessage({ kind: "success", text: `Issued as ${res.invoiceNumber}.` });
      } else if (dialog === "rebuild") {
        await api.post(`/billing/invoices/${detail.id}/rebuild`);
        setMessage({ kind: "success", text: "Rebuilt from the shipped orders." });
      } else if (dialog === "discard") {
        await api.delete(`/billing/invoices/${detail.id}`);
        navigate(backTo);
        return;
      } else if (dialog === "void") {
        await api.post(`/billing/invoices/${detail.id}/void`, { reason });
        setMessage(null); // the persistent "Voided …" banner says it
      }
      setDialog(null);
      load();
    } catch (err) {
      setDialogError(err instanceof ApiError ? err.message : "That didn't work. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  async function removeOrder(orderId: string) {
    if (!detail) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await api.post<{ note?: string }>(`/billing/invoices/${detail.id}/remove-order`, { order_id: orderId });
      setMessage({ kind: "warning", text: `Order taken off this invoice. ${res.note ?? ""}` });
      load();
    } catch (err) {
      setMessage({ kind: "error", text: err instanceof ApiError ? err.message : "Could not remove the order." });
    } finally {
      setBusy(false);
    }
  }

  if (error) {
    return (
      <div className="error-state">
        {error} <button className="btn" onClick={load}>Retry</button> <Link to={backTo}>Back to Billing</Link>
      </div>
    );
  }
  if (!detail) return <div className="skeleton" style={{ height: "10rem" }} />;

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <p className="ui-label">
            <Link to={backTo}>← Billing</Link>
          </p>
          <h1>
            {detail.invoiceNumber ? `Invoice ${detail.invoiceNumber}` : "Draft invoice"} <StatusPill status={detail.status} />
          </h1>
          <p className="ui-label">
            {detail.customerName} · week {formatDateMMDDYYYY(detail.weekStart)} – {formatDateMMDDYYYY(detail.weekEnd)} · {detail.orderCount} order(s)
          </p>
        </div>
        <div className="row">
          <a className="btn" href={`/api/v1/billing/invoices/${detail.id}/pdf`} download title={dirty ? "The PDF shows the saved version — save first" : undefined}>
            Download PDF
          </a>
          {editable && (
            <>
              <button type="button" className="btn" disabled={busy} onClick={() => setDialog("rebuild")}>
                Rebuild from orders
              </button>
              <button type="button" className="btn btn-primary" disabled={busy || lines.length === 0} onClick={() => setDialog("issue")}>
                Issue invoice
              </button>
            </>
          )}
          {detail.status === "ISSUED" && (
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => setDialog("void")}>
              Void invoice
            </button>
          )}
        </div>
      </div>

      {message && <div className={`banner banner-${message.kind}`}>{message.text}</div>}
      {detail.status === "VOID" && (
        <div className="banner banner-error">
          Voided {detail.voidedAt ? formatDateMMDDYYYY(detail.voidedAt) : ""}: {detail.voidReason}. This number is retired and won't be reused.
        </div>
      )}
      {editable && detail.staleMessage && (
        <div className="banner banner-error">
          <strong>This draft is out of date and can't be issued as it is.</strong> {detail.staleMessage}
        </div>
      )}
      {editable && (
        <div className="banner banner-warning">
          Draft — not an invoice yet. Check every line, then issue it. Prices come from Smart Charges; shipping and the combined discount are per order.
        </div>
      )}

      <div className="card">
        <div className="row" style={{ alignItems: "flex-start", gap: "3rem" }}>
          <div>
            <div className="ui-label">Billing / shipping address</div>
            <div style={{ fontWeight: 600 }}>{detail.customerName}</div>
            {detail.document.customerAddressLines.map((l) => (
              <div key={l}>{l}</div>
            ))}
          </div>
          <div>
            <div className="ui-label">Invoice date</div>
            {editable ? (
              <input type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} className="cell-input" />
            ) : (
              <div>{formatDateMMDDYYYY(detail.invoiceDate)}</div>
            )}
          </div>
          <div>
            <div className="ui-label">Due date ({detail.document.paymentTerms})</div>
            <div>{formatDateMMDDYYYY(editable && invoiceDate ? addDays(invoiceDate, 45) : detail.dueDate)}</div>
          </div>
          <div>
            <div className="ui-label">Location number</div>
            <div>{detail.locationCode === "GENERAL" ? "General" : detail.locationCode}</div>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th style={{ width: "22rem" }}>Description</th>
                <th>Product</th>
                <th style={{ width: "6rem" }}>Quantity</th>
                <th style={{ width: "7rem" }}>Unit price</th>
                <th style={{ width: "7rem", textAlign: "right" }}>Amount</th>
                {editable && <th></th>}
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={i}>
                  <td>
                    {editable ? (
                      <textarea
                        className="cell-input"
                        rows={l.description.includes("\n") ? 2 : 1}
                        value={l.description}
                        onChange={(e) => updateLine(i, { description: e.target.value })}
                        style={{ width: "100%" }}
                      />
                    ) : (
                      <span style={{ whiteSpace: "pre-line" }}>{l.description}</span>
                    )}
                  </td>
                  <td className="muted">{l.productLabel ?? "—"}</td>
                  <td>
                    {editable ? (
                      <input
                        type="number"
                        step="any"
                        className="cell-input"
                        value={l.quantity}
                        onChange={(e) => updateLine(i, { quantity: Number(e.target.value) })}
                        style={{ width: "5.5rem" }}
                      />
                    ) : (
                      l.quantity.toFixed(2)
                    )}
                  </td>
                  <td>
                    {editable ? (
                      <input
                        type="number"
                        step="0.01"
                        className="cell-input"
                        value={l.unitPrice}
                        onChange={(e) => updateLine(i, { unitPrice: Number(e.target.value) })}
                        style={{ width: "6rem" }}
                      />
                    ) : (
                      l.unitPrice.toFixed(2)
                    )}
                  </td>
                  <td style={{ textAlign: "right" }}>{formatMoney(lineAmount(l))}</td>
                  {editable && (
                    <td>
                      <button type="button" className="btn" title="Remove this line" onClick={() => setLines((prev) => prev.filter((_, idx) => idx !== i))}>
                        ×
                      </button>
                    </td>
                  )}
                </tr>
              ))}
              {lines.length === 0 && (
                <tr>
                  <td colSpan={editable ? 6 : 5}>
                    <div className="empty-state">No lines yet. Add one below.</div>
                  </td>
                </tr>
              )}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={4} style={{ textAlign: "right", fontWeight: 600 }}>
                  Total
                </td>
                <td style={{ textAlign: "right", fontWeight: 600 }}>{formatMoney(total)}</td>
                {editable && <td></td>}
              </tr>
            </tfoot>
          </table>
        </div>

        {editable && (
          <div className="row" style={{ marginTop: "0.75rem", alignItems: "flex-end" }}>
            <div className="field" style={{ marginBottom: 0 }}>
              <label>Add a charge</label>
              <select value={presetKey} onChange={(e) => setPresetKey(e.target.value)}>
                <option value="">Choose…</option>
                {detail.presets.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.label} ({p.unitPrice < 0 ? "-" : ""}${Math.abs(p.unitPrice).toFixed(2)})
                  </option>
                ))}
              </select>
            </div>
            <button type="button" className="btn" disabled={!presetKey} onClick={addPreset}>
              Add
            </button>
            <button type="button" className="btn" onClick={addCustomLine}>
              Add a custom line
            </button>
          </div>
        )}
      </div>

      {editable && (
        <div className="card">
          <div className="field" style={{ marginBottom: "0.75rem" }}>
            <label>Note (printed under the total, optional)</label>
            <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={600} />
          </div>
          <div className="row">
            <button type="button" className="btn btn-primary" disabled={!dirty || busy} onClick={save}>
              {busy ? "Saving…" : "Save changes"}
            </button>
            {dirty && <span className="muted">You have unsaved changes.</span>}
            <span style={{ flex: 1 }} />
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => setDialog("discard")}>
              Discard draft
            </button>
          </div>
        </div>
      )}
      {!editable && detail.notes && (
        <div className="card">
          <div className="ui-label">Note</div>
          <div>{detail.notes}</div>
        </div>
      )}

      {detail.orders.length > 0 && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Orders on this invoice ({detail.orders.length})</h3>
          <div className="row" style={{ gap: "0.5rem" }}>
            {detail.orders.map((o) => (
              <span key={o.orderId} className="badge badge-neutral" style={{ display: "inline-flex", gap: "0.4rem", alignItems: "center" }}>
                {o.contractNumber}
                {editable && (
                  <button
                    type="button"
                    title="Take this order off the invoice (it goes back to waiting to be invoiced)"
                    disabled={busy}
                    onClick={() => removeOrder(o.orderId)}
                    style={{ border: 0, background: "transparent", cursor: "pointer", padding: 0 }}
                  >
                    ×
                  </button>
                )}
              </span>
            ))}
          </div>
        </div>
      )}

      {dialog === "issue" && (
        <ConfirmModal
          title="Issue this invoice?"
          confirmLabel="Issue invoice"
          busy={busy}
          error={dialogError}
          onConfirm={runDialog}
          onClose={() => {
            setDialog(null);
            setDialogError(null);
          }}
        >
          {detail.customerName} — total <strong>{formatMoney(total)}</strong>. It gets its invoice number and is locked; its orders are marked Invoice
          = Yes. To correct it later you void it and create it again.
          {dirty && " Your unsaved changes will be saved first."}
        </ConfirmModal>
      )}
      {dialog === "rebuild" && (
        <ConfirmModal
          title="Rebuild from the shipped orders?"
          confirmLabel="Rebuild"
          busy={busy}
          error={dialogError}
          onConfirm={runDialog}
          onClose={() => {
            setDialog(null);
            setDialogError(null);
          }}
        >
          Every line is recalculated from the orders as they are now. Any lines you added or changed by hand will be lost.
        </ConfirmModal>
      )}
      {dialog === "discard" && (
        <ConfirmModal
          title="Discard this draft?"
          confirmLabel="Discard draft"
          danger
          busy={busy}
          error={dialogError}
          onConfirm={runDialog}
          onClose={() => {
            setDialog(null);
            setDialogError(null);
          }}
        >
          The draft is deleted and its orders go back to waiting to be invoiced.
        </ConfirmModal>
      )}
      {dialog === "void" && (
        <ConfirmModal
          title="Void this invoice?"
          confirmLabel="Void invoice"
          danger
          reasonLabel="Reason (required)"
          busy={busy}
          error={dialogError}
          onConfirm={runDialog}
          onClose={() => {
            setDialog(null);
            setDialogError(null);
          }}
        >
          Invoice {detail.invoiceNumber} is cancelled and its number is retired. Its orders go back to waiting to be invoiced and their Invoice flag is
          cleared.
        </ConfirmModal>
      )}
    </div>
  );
}
