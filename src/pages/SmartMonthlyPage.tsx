import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useAuth } from "../context/AuthContext";
import { api, ApiError } from "../lib/api";
import { formatDateMMDDYYYY } from "../lib/dateFormat";
import { formatMoney } from "./BillingPage";

interface MonthNumbers {
  month: string;
  total: number;
  combined: number;
  individual: number;
  legacyCombined: number;
  legacyIndividual: number;
  smartCombined: number;
  smartIndividual: number;
}

interface Report {
  year: number;
  years: number[];
  threshold: number;
  thresholdFromYear: number | null;
  baselineThrough: string | null;
  months: MonthNumbers[];
  quarters: {
    quarter: number;
    total: number;
    overUnder: number;
    status: "CLOSED" | "IN_PROGRESS" | "NOT_STARTED";
    prices: number[];
    urnSales: number;
    rebateIfReached: number;
    rebate: number;
  }[];
  rebateRate: number;
  rebateTotal: number;
  /** Set when some urns shipped after the last billed day, so their price is not confirmed yet. */
  provisionalPrice: { after: string; price: number } | null;
  states: { state: string; months: number[]; total: number }[];
  total: number;
  comparison: { month: string; spreadsheet: number; app: number; difference: number }[];
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const COLUMNS = ["total", "combined", "individual", "legacyCombined", "legacyIndividual", "smartCombined", "smartIndividual"] as const;
const num = (n: number) => n.toLocaleString("en-US");
const monthName = (key: string) => MONTH_NAMES[Number(key.slice(5, 7)) - 1];

function QuarterCard({ q, threshold }: { q: Report["quarters"][number]; threshold: number }) {
  const over = q.overUnder >= 0;
  return (
    <div className="card">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <span className="ui-label">Quarter {q.quarter}</span>
        {q.status === "NOT_STARTED" ? (
          <span className="badge badge-neutral">Not started</span>
        ) : over ? (
          <span className="badge badge-ready">Threshold reached</span>
        ) : q.status === "CLOSED" ? (
          <span className="badge badge-exception">Below threshold</span>
        ) : (
          <span className="badge badge-pretransit">In progress</span>
        )}
      </div>
      <div style={{ fontSize: "2rem", fontWeight: 700 }}>{num(q.total)}</div>
      {q.status !== "NOT_STARTED" && (
        <div style={{ color: over ? "var(--color-success)" : q.status === "CLOSED" ? "var(--color-danger)" : "var(--color-text-muted)" }}>
          {over
            ? `${num(q.overUnder)} over the ${num(threshold)} threshold`
            : q.status === "CLOSED"
              ? `${num(-q.overUnder)} under the ${num(threshold)} threshold`
              : `${num(-q.overUnder)} more to reach ${num(threshold)}`}
        </div>
      )}
      {q.status !== "NOT_STARTED" && (
        <div style={{ marginTop: "var(--space-2)" }}>
          Rebate: <strong>{formatMoney(q.rebate)}</strong>
          {q.status === "IN_PROGRESS" && !over && (
            <div style={{ color: "var(--color-text-muted)" }}>{formatMoney(q.rebateIfReached)} so far, due only if the threshold is reached</div>
          )}
        </div>
      )}
    </div>
  );
}

/** Smart Monthly Numbers: urns shipped per month, quarter and state — what the Smart rebates are decided with. */
export default function SmartMonthlyPage() {
  const isAdmin = useAuth().user?.role === "ADMIN"; // everyone else reads it; the threshold is an Admin setting
  const [year, setYear] = useState<number | null>(null);
  const [data, setData] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [thresholdInput, setThresholdInput] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    return api
      .get<Report>(`/smart-monthly${year ? `?year=${year}` : ""}`)
      .then(setData)
      .catch((err) => setError(err instanceof ApiError ? err.message : "Couldn't load the monthly numbers."));
  }, [year]);

  useEffect(() => {
    void load();
  }, [load]);

  async function saveThreshold(e: FormEvent) {
    e.preventDefault();
    if (!data) return;
    setSaveError(null);
    try {
      await api.patch("/smart-monthly/threshold", { year: data.year, threshold: Number(thresholdInput) });
      setEditing(false);
      await load();
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : "Couldn't save the threshold.");
    }
  }

  if (!data) return error ? <div className="banner banner-error">{error}</div> : <div className="ui-label">Loading…</div>;

  const totals = COLUMNS.map((k) => data.months.reduce((n, m) => n + m[k], 0));
  const comparisonTotals = (["spreadsheet", "app", "difference"] as const).map((k) => data.comparison.reduce((n, r) => n + r[k], 0));

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Smart Monthly Numbers</h1>
          <p style={{ color: "var(--color-text-muted)", margin: 0 }}>
            Urns shipped per month, quarter and state, for the Smart rebates.
            {data.baselineThrough &&
              ` Through ${formatDateMMDDYYYY(data.baselineThrough)} the numbers come from the Smart Monthly Numbers spreadsheet; after that, from the orders marked shipped here.`}
          </p>
        </div>
        <div className="row">
          <select className="cell-input" aria-label="Year" value={data.year} onChange={(e) => setYear(Number(e.target.value))}>
            {data.years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
          <a className="btn" href={`/api/v1/smart-monthly/export?year=${data.year}`} download>
            Export to Excel (.xls)
          </a>
        </div>
      </div>

      {error && <div className="banner banner-error">{error}</div>}

      <div className="row">
        {editing ? (
          <form className="row" onSubmit={saveThreshold}>
            <label htmlFor="threshold">Quarterly threshold for rebate, {data.year}</label>
            <input
              id="threshold"
              className="cell-input"
              style={{ width: "7rem" }}
              inputMode="numeric"
              value={thresholdInput}
              onChange={(e) => setThresholdInput(e.target.value)}
              autoFocus
            />
            <button className="btn btn-primary" type="submit" disabled={!/^[1-9]\d*$/.test(thresholdInput)}>
              Save
            </button>
            <button className="btn" type="button" onClick={() => setEditing(false)}>
              Back
            </button>
            {saveError && <span style={{ color: "var(--color-danger)" }}>{saveError}</span>}
          </form>
        ) : (
          <>
            <span>
              Quarterly threshold for rebate: <strong>{num(data.threshold)}</strong> urns
              {data.thresholdFromYear && ` (carried over from ${data.thresholdFromYear}${isAdmin ? ` — set the one for ${data.year}` : ""})`}
            </span>
            {isAdmin && (
              <button
                className="btn"
                type="button"
                onClick={() => {
                  setThresholdInput(String(data.threshold));
                  setSaveError(null);
                  setEditing(true);
                }}
              >
                Change
              </button>
            )}
          </>
        )}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(11rem, 1fr))", gap: "var(--space-4)" }}>
        {data.quarters.map((q) => (
          <QuarterCard key={q.quarter} q={q} threshold={data.threshold} />
        ))}
      </div>

      <div className="card" style={{ overflowX: "auto" }}>
        <h3 style={{ marginTop: 0 }}>Rebate</h3>
        <table className="data-table monthly-table">
          <thead>
            <tr>
              <th>Quarter</th>
              <th>Urns</th>
              <th>Urn price</th>
              <th>Urn sales</th>
              <th>{data.rebateRate * 100}% of sales</th>
              <th>Rebate</th>
            </tr>
          </thead>
          <tbody>
            {data.quarters
              .filter((q) => q.status !== "NOT_STARTED")
              .map((q) => (
                <tr key={q.quarter}>
                  <td>Quarter {q.quarter}</td>
                  <td>{num(q.total)}</td>
                  <td>{q.prices.map(formatMoney).join(" / ")}</td>
                  <td>{formatMoney(q.urnSales)}</td>
                  <td>{formatMoney(q.rebateIfReached)}</td>
                  <td>
                    <strong>{formatMoney(q.rebate)}</strong>
                  </td>
                </tr>
              ))}
          </tbody>
          <tfoot>
            <tr className="totals-row">
              <td colSpan={5}>Total {data.year}</td>
              <td>{formatMoney(data.rebateTotal)}</td>
            </tr>
          </tfoot>
        </table>
        <p style={{ color: "var(--color-text-muted)", marginBottom: 0 }}>
          Urns × urn price × {data.rebateRate * 100}%. A quarter below the threshold gets no rebate. The price is what was invoiced for the
          urn on the day it shipped, not the current Smart Charges amount.
          {data.provisionalPrice &&
            ` Urns shipped after ${formatDateMMDDYYYY(data.provisionalPrice.after)} use the last invoiced price (${formatMoney(data.provisionalPrice.price)}) until their invoices are synced.`}
        </p>
      </div>

      <div className="card" style={{ overflowX: "auto" }}>
        <h3 style={{ marginTop: 0 }}>Urns shipped per month</h3>
        <table className="data-table monthly-table">
          <thead>
            <tr>
              <th>Month</th>
              <th>Total</th>
              <th>Combined</th>
              <th>Individual</th>
              <th>Legacy Combined</th>
              <th>Legacy Individual</th>
              <th>Smart Combined</th>
              <th>Smart Individual</th>
            </tr>
          </thead>
          <tbody>
            {data.months.map((m) => (
              <tr key={m.month}>
                <td>{monthName(m.month)}</td>
                {COLUMNS.map((k) => (
                  <td key={k}>{num(m[k])}</td>
                ))}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="totals-row">
              <td>Total</td>
              {totals.map((t, i) => (
                <td key={COLUMNS[i]}>{num(t)}</td>
              ))}
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="card" style={{ overflowX: "auto" }}>
        <h3 style={{ marginTop: 0 }}>Urns shipped per state</h3>
        <table className="data-table monthly-table">
          <thead>
            <tr>
              <th>State</th>
              {MONTH_NAMES.map((m) => (
                <th key={m}>{m.slice(0, 3)}</th>
              ))}
              <th>Total</th>
            </tr>
          </thead>
          <tbody>
            {data.states.map((s) => (
              <tr key={s.state}>
                <td>{s.state}</td>
                {s.months.map((n, i) => (
                  <td key={i} style={n === 0 ? { color: "var(--color-text-muted)" } : undefined}>
                    {num(n)}
                  </td>
                ))}
                <td>
                  <strong>{num(s.total)}</strong>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="totals-row">
              <td>Total</td>
              {data.months.map((m) => (
                <td key={m.month}>{num(m.total)}</td>
              ))}
              <td>{num(data.total)}</td>
            </tr>
          </tfoot>
        </table>
        <p style={{ color: "var(--color-text-muted)", marginBottom: 0 }}>Only states with at least one urn are listed.</p>
      </div>

      {data.baselineThrough && (
        <div className="card" style={{ overflowX: "auto" }}>
          <h3 style={{ marginTop: 0 }}>Spreadsheet vs. this app</h3>
          <p style={{ color: "var(--color-text-muted)", marginTop: 0 }}>
            Through {formatDateMMDDYYYY(data.baselineThrough)}. The report uses the spreadsheet column; the app column is what is loaded here.
          </p>
          <table className="data-table monthly-table">
            <thead>
              <tr>
                <th>Month</th>
                <th>Spreadsheet</th>
                <th>This app</th>
                <th>Difference</th>
              </tr>
            </thead>
            <tbody>
              {data.comparison.map((r) => (
                <tr key={r.month}>
                  <td>{monthName(r.month)}</td>
                  <td>{num(r.spreadsheet)}</td>
                  <td>{num(r.app)}</td>
                  <td>{r.difference > 0 ? `+${num(r.difference)}` : num(r.difference)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="totals-row">
                <td>Total</td>
                {comparisonTotals.map((t, i) => (
                  <td key={i}>{num(t)}</td>
                ))}
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </div>
  );
}
