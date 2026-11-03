import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api, ApiError } from "../lib/api";
import { useAuth } from "../context/AuthContext";
import { formatDateMMDDYYYY } from "../lib/dateFormat";
import ConfirmModal from "../components/ConfirmModal";

interface Pending {
  locationCode: string;
  customerName: string;
  orderCount: number;
  combinedCount: number;
  urnOnlyCount: number;
  estimatedTotal: number;
}

export interface InvoiceSummary {
  id: string;
  locationCode: string;
  customerName: string;
  weekStart: string;
  weekEnd: string;
  invoiceDate: string;
  dueDate: string;
  status: "DRAFT" | "ISSUED" | "VOID";
  invoiceNumber: string | null;
  orderCount: number;
  total: number;
  /** Drafts only (overview): how many of its orders were marked Invoice = Yes after it was made. */
  staleOrderCount?: number;
}

interface Overview {
  weekEnd: string;
  weekStart: string;
  weekOptions: string[];
  odooSync: { lastSyncedAt: string | null; lastDetail: string | null };
  counter: { year: number; nextNumber: number; formatted: string };
  pending: Pending[];
  invoices: InvoiceSummary[];
  warnings: string[];
}

export function formatMoney(n: number): string {
  return `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function StatusPill({ status }: { status: InvoiceSummary["status"] }) {
  if (status === "ISSUED") return <span className="badge badge-ready">Issued</span>;
  if (status === "VOID") return <span className="badge badge-exception">Void</span>;
  return <span className="badge badge-pretransit">Draft</span>;
}

function sumOf<T>(rows: T[], pick: (row: T) => number): number {
  return Math.round(rows.reduce((total, row) => total + pick(row), 0) * 100) / 100;
}

function weekLabel(weekEnd: string, weekStart?: string): string {
  const start = weekStart ?? new Date(new Date(`${weekEnd}T12:00:00Z`).getTime() - 6 * 86400000).toISOString().slice(0, 10);
  return `Fri ${formatDateMMDDYYYY(start).slice(0, 5)} – Thu ${formatDateMMDDYYYY(weekEnd)}`;
}

/** The check made when the page opens is skipped if Odoo was already checked this recently. */
const AUTO_CHECK_MAX_AGE_MINUTES = 5;

/** "Oct 23, 2026, 1:05 PM" in the viewer's own time zone. */
function formatSyncedAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

export default function BillingPage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const weekParam = params.get("week");

  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null); // what is running, for the progress text
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmIssueAll, setConfirmIssueAll] = useState(false);
  const [syncingOdoo, setSyncingOdoo] = useState(false);
  const [syncWait, setSyncWait] = useState<string | null>(null); // "Odoo was just checked…" legend for Sync now
  const autoCheckedOdoo = useRef(false); // the automatic Odoo check runs once per visit

  const [blankLocation, setBlankLocation] = useState("GENERAL");
  const [editingCounter, setEditingCounter] = useState(false);
  const [counterInput, setCounterInput] = useState("");

  const load = useCallback(() => {
    setError(null);
    api
      .get<Overview>(`/billing/overview${weekParam ? `?week_end=${weekParam}` : ""}`)
      .then(setData)
      .catch((err) => setError(err instanceof ApiError ? err.message : "Couldn't load Billing."));
  }, [weekParam]);

  useEffect(() => {
    load();
  }, [load]);

  /**
   * Reads the invoices from Odoo (read-only) and marks the orders already invoiced there.
   * `auto` = the check the page makes by itself right after it opens: the server skips it if
   * Odoo was checked in the last few minutes, and the screen only speaks up if it found
   * something or failed. The "Sync now" button always runs and always reports.
   */
  async function syncOdoo(auto = false) {
    setSyncingOdoo(true);
    setBusy(auto ? "Checking Odoo for invoices already issued there…" : "Syncing with Odoo…");
    setActionError(null);
    setSyncWait(null);
    if (!auto) setNotice(null);
    let reload = true;
    try {
      const res = await api.post<{ checked?: number; orderLinks?: number; flaggedYes?: number; skipped?: boolean; waitedForOtherRun?: boolean }>(
        "/billing/odoo-sync",
        auto ? { max_age_minutes: AUTO_CHECK_MAX_AGE_MINUTES } : {},
        { timeoutMs: 180_000 },
      );
      if (res.skipped) {
        reload = Boolean(res.waitedForOtherRun); // checked a moment ago → nothing changed, unless we waited for another run
      } else if (!auto) {
        setNotice(
          `Odoo sync finished — checked ${res.checked} invoice(s); ${res.orderLinks} new order link(s); ${res.flaggedYes} order(s) now marked as invoiced.`,
        );
      } else if ((res.flaggedYes ?? 0) > 0 || (res.orderLinks ?? 0) > 0) {
        setNotice(`Checked Odoo — ${res.flaggedYes} order(s) were already invoiced there and are now marked Invoice = Yes.`);
      }
    } catch (err) {
      if (!auto && err instanceof ApiError && err.status === 429) {
        // Checked a moment ago: the server says how long to wait. Nothing was queried; nothing to reload.
        reload = false;
        setSyncWait(err.message);
        return;
      }
      const why = err instanceof ApiError ? err.message : "no answer";
      setActionError(
        auto
          ? `Couldn't check Odoo just now (${why}). The list below may include orders already invoiced there — press "Sync now" to try again.`
          : err instanceof ApiError
            ? `Odoo sync failed: ${err.message}`
            : "Odoo sync failed.",
      );
    } finally {
      setBusy(null);
      setSyncingOdoo(false);
      if (reload) load();
    }
  }

  // As soon as the list is on screen, check Odoo once (read-only) so what was invoiced
  // there is already known before anyone creates drafts.
  useEffect(() => {
    if (data && !autoCheckedOdoo.current) {
      autoCheckedOdoo.current = true;
      void syncOdoo(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const drafts = data?.invoices.filter((i) => i.status === "DRAFT") ?? [];
  const issued = data?.invoices.filter((i) => i.status === "ISSUED") ?? [];
  const voided = data?.invoices.filter((i) => i.status === "VOID") ?? [];
  // Drafts that went stale: some of their orders were marked Invoice = Yes (Odoo / staff) after the draft was made.
  const staleDrafts = drafts.filter((d) => (d.staleOrderCount ?? 0) > 0);
  // Totals (2026-10-23): a Total row under each table. Void invoices are never counted;
  // the invoices table also splits Issued (final) from Drafts (still editable).
  const pendingTotals = {
    orders: sumOf(data?.pending ?? [], (p) => p.orderCount),
    combined: sumOf(data?.pending ?? [], (p) => p.combinedCount),
    urnOnly: sumOf(data?.pending ?? [], (p) => p.urnOnlyCount),
    amount: sumOf(data?.pending ?? [], (p) => p.estimatedTotal),
  };
  const issuedTotals = { count: issued.length, orders: sumOf(issued, (i) => i.orderCount), amount: sumOf(issued, (i) => i.total) };
  const draftTotals = { count: drafts.length, orders: sumOf(drafts, (i) => i.orderCount), amount: sumOf(drafts, (i) => i.total) };

  async function createDraft(locationCode: string) {
    if (!data) return;
    await api.post("/billing/generate", { week_end: data.weekEnd, location_code: locationCode });
  }

  async function createAllDrafts() {
    if (!data) return;
    setActionError(null);
    setNotice(null);
    const failures: string[] = [];
    let created = 0;
    for (const [i, p] of data.pending.entries()) {
      setBusy(`Creating drafts… ${i + 1} of ${data.pending.length} (${p.customerName})`);
      try {
        await createDraft(p.locationCode);
        created += 1;
      } catch (err) {
        failures.push(`${p.customerName}: ${err instanceof ApiError ? err.message : "failed"}`);
      }
    }
    setBusy(null);
    if (failures.length) setActionError(`Created ${created} draft(s). ${failures.length} failed — ${failures.slice(0, 3).join(" · ")}`);
    else setNotice(`Created ${created} draft invoice(s). Review each one, then issue them.`);
    load();
  }

  async function createOne(locationCode: string) {
    setActionError(null);
    setNotice(null);
    setBusy(`Creating draft for ${locationCode}…`);
    try {
      await createDraft(locationCode);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not create the draft.");
    } finally {
      setBusy(null);
      load();
    }
  }

  async function createBlank(e: FormEvent) {
    e.preventDefault();
    if (!data) return;
    setActionError(null);
    setBusy("Creating a blank invoice…");
    try {
      const created = await api.post<InvoiceSummary>("/billing/invoices", { week_end: data.weekEnd, location_code: blankLocation.trim().toUpperCase() });
      navigate(`/billing/${created.id}?week=${data.weekEnd}`);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not create the invoice.");
      setBusy(null);
    }
  }

  async function issueAll() {
    if (!data) return;
    setBusy("Issuing invoices…");
    setActionError(null);
    try {
      const res = await api.post<{ issued: unknown[]; skipped: { customerName: string; message: string }[] }>("/billing/issue-all", { week_end: data.weekEnd });
      setConfirmIssueAll(false);
      if (res.skipped.length) {
        setActionError(`Issued ${res.issued.length}. Skipped ${res.skipped.length}: ${res.skipped.map((s) => `${s.customerName} (${s.message})`).slice(0, 3).join(" · ")}`);
      } else {
        setNotice(`Issued ${res.issued.length} invoice(s).`);
      }
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not issue the invoices.");
      setConfirmIssueAll(false);
    } finally {
      setBusy(null);
      load();
    }
  }

  async function saveCounter(e: FormEvent) {
    e.preventDefault();
    try {
      await api.patch("/billing/counter", { next_number: Number(counterInput) });
      setEditingCounter(false);
      load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not change the number.");
    }
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Billing</h1>
          <p className="ui-label">
            One invoice per Smart location each week (Friday to Thursday), created and numbered here. Nothing is written to Odoo.
          </p>
        </div>
        {data && (
          <div className="row">
            <div className="field" style={{ marginBottom: 0 }}>
              <label>Odoo invoices</label>
              <div className="row" style={{ gap: "var(--space-2)", alignItems: "center" }}>
                <button
                  type="button"
                  className="btn"
                  disabled={busy !== null}
                  onClick={() => void syncOdoo()}
                  title="Reads the invoices from Odoo and marks the orders already invoiced there. Nothing is written to Odoo."
                >
                  {syncingOdoo ? "Syncing…" : "Sync now"}
                </button>
                <span className="ui-label" title={data.odooSync.lastDetail ?? undefined}>
                  {data.odooSync.lastSyncedAt ? `Last synced ${formatSyncedAt(data.odooSync.lastSyncedAt)}` : "Not synced yet"}
                </span>
              </div>
            </div>
            <div className="field" style={{ marginBottom: 0 }}>
              <label>Week</label>
              <select value={data.weekEnd} onChange={(e) => setParams({ week: e.target.value })}>
                {data.weekOptions.map((w) => (
                  <option key={w} value={w}>
                    {weekLabel(w)}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}
      </div>

      {error && (
        <div className="error-state">
          {error} <button className="btn" onClick={load}>Retry</button>
        </div>
      )}
      {!data && !error && <div className="skeleton" style={{ height: "8rem" }} />}

      {data && (
        <>
          {busy && <div className="banner banner-warning">{busy} Keep this page open.</div>}
          {syncWait && <div className="banner banner-warning">{syncWait}</div>}
          {staleDrafts.length > 0 && (
            <div className="banner banner-error">
              {staleDrafts.length} draft(s) are out of date and can't be issued as they are:{" "}
              {staleDrafts.map((d) => `${d.customerName} (${d.staleOrderCount} order${d.staleOrderCount === 1 ? "" : "s"} already invoiced)`).join(", ")}.
              Some of their orders were marked Invoice = Yes after the draft was made (invoiced in Odoo or elsewhere). Open each one and
              rebuild it, or discard it if nothing is left to bill.
            </div>
          )}
          {actionError && <div className="banner banner-error">{actionError}</div>}
          {notice && <div className="banner banner-success">{notice}</div>}
          {data.warnings.map((w) => (
            <div key={w} className="banner banner-warning">
              {w}
            </div>
          ))}

          <div className="card">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <h3 style={{ margin: 0 }}>Waiting to be invoiced — {weekLabel(data.weekEnd, data.weekStart)}</h3>
              {data.pending.length > 0 && (
                <button type="button" className="btn btn-primary" disabled={busy !== null} onClick={createAllDrafts}>
                  Create drafts for all {data.pending.length} location(s)
                </button>
              )}
            </div>
            <p className="muted" style={{ margin: "0.25rem 0 0.75rem" }}>
              Every shipped order (the Shipped list) labeled in this window that isn't invoiced yet. Orders marked Invoice = Yes (already invoiced in
              Odoo or here) are left out; orders missed in an earlier week since the dashboard took over are included.
            </p>
            {data.pending.length === 0 ? (
              <div className="empty-state">Nothing is waiting to be invoiced for this week.</div>
            ) : (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Location</th>
                      <th>Orders</th>
                      <th>Combined</th>
                      <th>Urn-only</th>
                      <th>Estimated total</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.pending.map((p) => (
                      <tr key={p.locationCode}>
                        <td>{p.customerName}</td>
                        <td>{p.orderCount}</td>
                        <td>{p.combinedCount}</td>
                        <td>{p.urnOnlyCount}</td>
                        <td>{formatMoney(p.estimatedTotal)}</td>
                        <td>
                          <button type="button" className="btn" disabled={busy !== null} onClick={() => createOne(p.locationCode)}>
                            Create draft
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="totals-row">
                      <td>
                        Total · {data.pending.length} location{data.pending.length === 1 ? "" : "s"}
                      </td>
                      <td>{pendingTotals.orders}</td>
                      <td>{pendingTotals.combined}</td>
                      <td>{pendingTotals.urnOnly}</td>
                      <td>{formatMoney(pendingTotals.amount)}</td>
                      <td></td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
            <form className="row" onSubmit={createBlank} style={{ marginTop: "1rem", alignItems: "flex-end" }}>
              <div className="field" style={{ marginBottom: 0 }}>
                <label title="For sales that aren't in the app, e.g. the urn-only “Smart Order” invoice">New blank invoice for</label>
                <input
                  value={blankLocation}
                  onChange={(e) => setBlankLocation(e.target.value)}
                  placeholder="GENERAL or a 4-digit location"
                  style={{ width: "14rem" }}
                />
              </div>
              <button type="submit" className="btn" disabled={busy !== null}>
                Create blank invoice
              </button>
            </form>
          </div>

          <div className="card">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <h3 style={{ margin: 0 }}>Invoices for this week</h3>
              <div className="row">
                {drafts.length > 0 && (
                  <button type="button" className="btn btn-primary" disabled={busy !== null} onClick={() => setConfirmIssueAll(true)}>
                    Issue all {drafts.length} draft(s)
                  </button>
                )}
                {issued.length > 0 && (
                  <a className="btn" href={`/api/v1/billing/pdf-zip?week_end=${data.weekEnd}`} download>
                    Download all PDFs (ZIP)
                  </a>
                )}
              </div>
            </div>
            {data.invoices.length === 0 ? (
              <div className="empty-state" style={{ marginTop: "0.75rem" }}>
                No invoices yet for this week. Create drafts above.
              </div>
            ) : (
              <div className="table-scroll" style={{ marginTop: "0.75rem" }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Location</th>
                      <th>Invoice</th>
                      <th>Invoice date</th>
                      <th>Orders</th>
                      <th>Total</th>
                      <th>Status</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.invoices.map((inv) => (
                      <tr key={inv.id}>
                        <td>{inv.customerName}</td>
                        <td>{inv.invoiceNumber ?? "—"}</td>
                        <td>{formatDateMMDDYYYY(inv.invoiceDate)}</td>
                        <td>{inv.orderCount}</td>
                        <td>{formatMoney(inv.total)}</td>
                        <td>
                          <StatusPill status={inv.status} />
                          {inv.status === "DRAFT" && (inv.staleOrderCount ?? 0) > 0 && (
                            <span
                              className="badge badge-exception"
                              style={{ marginLeft: "0.4rem" }}
                              title={`${inv.staleOrderCount} order(s) on this draft are already marked Invoice = Yes. Rebuild or discard it before issuing.`}
                            >
                              Out of date
                            </span>
                          )}
                        </td>
                        <td className="row" style={{ flexWrap: "nowrap", gap: "0.35rem" }}>
                          <Link className="btn" to={`/billing/${inv.id}?week=${data.weekEnd}`}>
                            {inv.status === "DRAFT" ? "Review / edit" : "Open"}
                          </Link>
                          <a className="btn" href={`/api/v1/billing/invoices/${inv.id}/pdf`} download>
                            PDF
                          </a>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    {issuedTotals.count > 0 && (
                      <tr className="totals-row">
                        <td colSpan={3}>
                          {drafts.length > 0 ? "Issued" : "Total issued"} · {issuedTotals.count} invoice{issuedTotals.count === 1 ? "" : "s"}
                        </td>
                        <td>{issuedTotals.orders}</td>
                        <td>{formatMoney(issuedTotals.amount)}</td>
                        <td colSpan={2}></td>
                      </tr>
                    )}
                    {draftTotals.count > 0 && (
                      <tr className="totals-row">
                        <td colSpan={3}>
                          Drafts (not final yet) · {draftTotals.count} invoice{draftTotals.count === 1 ? "" : "s"}
                        </td>
                        <td>{draftTotals.orders}</td>
                        <td>{formatMoney(draftTotals.amount)}</td>
                        <td colSpan={2}></td>
                      </tr>
                    )}
                    {draftTotals.count > 0 && issuedTotals.count > 0 && (
                      <tr className="totals-row totals-row-grand">
                        <td colSpan={3}>Total · {issuedTotals.count + draftTotals.count} invoices</td>
                        <td>{issuedTotals.orders + draftTotals.orders}</td>
                        <td>{formatMoney(Math.round((issuedTotals.amount + draftTotals.amount) * 100) / 100)}</td>
                        <td colSpan={2}></td>
                      </tr>
                    )}
                  </tfoot>
                </table>
                {voided.length > 0 && (
                  <p className="muted" style={{ fontSize: "0.8125rem", margin: "0.5rem 0.75rem" }}>
                    {voided.length} void invoice{voided.length === 1 ? "" : "s"} not counted in the totals.
                  </p>
                )}
              </div>
            )}
          </div>

          <p className="muted" style={{ fontSize: "0.8125rem" }}>
            Next invoice number: <strong>{data.counter.formatted}</strong>
            {user?.role === "ADMIN" && !editingCounter && (
              <>
                {" · "}
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setEditingCounter(true);
                    setCounterInput(String(data.counter.nextNumber));
                  }}
                >
                  Change
                </button>
              </>
            )}
            {editingCounter && (
              <form onSubmit={saveCounter} style={{ display: "inline-flex", gap: "0.4rem", marginLeft: "0.5rem" }}>
                <input
                  type="number"
                  min={1}
                  max={99999}
                  value={counterInput}
                  onChange={(e) => setCounterInput(e.target.value)}
                  style={{ width: "6rem" }}
                />
                <button type="submit" className="btn btn-primary">
                  Save
                </button>
                <button type="button" className="btn" onClick={() => setEditingCounter(false)}>
                  Cancel
                </button>
              </form>
            )}
          </p>
        </>
      )}

      {confirmIssueAll && (
        <ConfirmModal
          title="Issue all drafts?"
          confirmLabel={`Issue ${drafts.length} invoice(s)`}
          busy={busy !== null}
          onConfirm={issueAll}
          onClose={() => setConfirmIssueAll(false)}
        >
          Each draft gets its invoice number (in location order) and is locked, and its orders are marked Invoice = Yes. To correct an issued invoice
          you void it and create it again.
        </ConfirmModal>
      )}
    </div>
  );
}
