import { useEffect, useState } from "react";
import { api, ApiError } from "../../lib/api";
import { useAuth } from "../../context/AuthContext";

interface HoldRule {
  id: string;
  state: string;
  nominal_business_days: number;
  allowed_variance_days: number;
  active: number;
  effective_from: string;
}

interface PendingState {
  state: string;
  orderCount: number;
}

export default function HoldRulesPage() {
  // Viewing is open to any authenticated staff (2026-08-27); editing stays
  // Admin-only — confirmed explicitly via AskUserQuestion rather than
  // assumed, since "visible to everyone" was ambiguous between just
  // viewing and also being able to change this app's core hold-period
  // compliance mechanic. The PATCH endpoint itself still enforces this
  // server-side (worker/routes/admin/holdRules.ts) regardless of what
  // the UI shows.
  const { user } = useAuth();
  const isAdmin = user?.role === "ADMIN";
  const [rules, setRules] = useState<HoldRule[] | null>(null);
  const [error, setError] = useState(false);
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  // States a CET import let through with no active rule yet (2026-08-28) —
  // those orders are real, imported, and held, but can't ship until
  // someone sets a hold period for the state. Loaded/shown to any staff,
  // resolved (POST /admin/hold-rules) only by Admin, same split as the
  // main table below.
  const [pendingStates, setPendingStates] = useState<PendingState[] | null>(null);
  const [pendingDays, setPendingDays] = useState<Record<string, string>>({});
  const [resolving, setResolving] = useState<string | null>(null);
  const [resolveNotice, setResolveNotice] = useState<string | null>(null);

  function load() {
    setError(false);
    api
      .get<HoldRule[]>("/admin/hold-rules")
      .then(setRules)
      .catch(() => setError(true));
  }

  function loadPendingStates() {
    api
      .get<PendingState[]>("/admin/hold-rules/pending-states")
      .then(setPendingStates)
      .catch(() => setPendingStates(null));
  }

  useEffect(() => {
    load();
    loadPendingStates();
  }, []);

  async function resolvePendingState(state: string) {
    const raw = pendingDays[state];
    const days = Number(raw);
    if (!Number.isFinite(days) || days < 0) {
      setSaveError("Nominal days must be a non-negative number.");
      return;
    }
    setResolving(state);
    setSaveError(null);
    setResolveNotice(null);
    try {
      const res = await api.post<{ resolvedPendingOrderCount: number }>("/admin/hold-rules", {
        state,
        nominal_business_days: days,
      });
      setResolveNotice(
        `Hold rule created for "${state}" — ${res.resolvedPendingOrderCount} order(s) released from pending.`,
      );
      setPendingDays((prev) => {
        const next = { ...prev };
        delete next[state];
        return next;
      });
      load();
      loadPendingStates();
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : "Could not set the hold rule.");
    } finally {
      setResolving(null);
    }
  }

  async function save(rule: HoldRule) {
    const raw = editing[rule.id];
    if (raw === undefined) return;
    const days = Number(raw);
    if (!Number.isFinite(days) || days < 0) {
      setSaveError("Nominal days must be a non-negative number.");
      return;
    }
    setSaving(rule.id);
    setSaveError(null);
    try {
      await api.patch(`/admin/hold-rules/${rule.id}`, { nominal_business_days: days });
      setEditing((prev) => {
        const next = { ...prev };
        delete next[rule.id];
        return next;
      });
      load();
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : "Could not save.");
    } finally {
      setSaving(null);
    }
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Hold Rules</h1>
          <p className="ui-label">
            Hold period per state, in calendar days (weekends and holidays included). Changing a rule doesn't recalculate existing orders — each order
            snapshots the rule that applied when it was imported.
            {!isAdmin && " View only — ask an Admin to change a state's hold period."}
          </p>
        </div>
      </div>

      {saveError && <div className="banner banner-error">{saveError}</div>}
      {resolveNotice && <div className="banner banner-success">{resolveNotice}</div>}

      {pendingStates && pendingStates.length > 0 && (
        <div className="card">
          <h3 style={{ marginBottom: "0.5rem" }}>Pending states</h3>
          <p className="ui-label" style={{ marginBottom: "1rem" }}>
            Imported from a CET file with no hold rule configured yet — these orders are on hold and can't ship until
            one is set.
          </p>
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>State</th>
                  <th>Order(s) waiting</th>
                  {isAdmin && <th>Nominal Days</th>}
                  {isAdmin && <th></th>}
                </tr>
              </thead>
              <tbody>
                {pendingStates.map((p) => (
                  <tr key={p.state}>
                    <td>{p.state}</td>
                    <td>{p.orderCount}</td>
                    {isAdmin && (
                      <td>
                        <input
                          type="number"
                          min={0}
                          placeholder="e.g. 23"
                          style={{ width: "5rem" }}
                          value={pendingDays[p.state] ?? ""}
                          onChange={(e) => setPendingDays((prev) => ({ ...prev, [p.state]: e.target.value }))}
                        />
                      </td>
                    )}
                    {isAdmin && (
                      <td>
                        <button
                          type="button"
                          className="btn"
                          disabled={!pendingDays[p.state] || resolving === p.state}
                          onClick={() => resolvePendingState(p.state)}
                        >
                          {resolving === p.state ? "Saving…" : "Set hold rule"}
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="card">
        {error && (
          <div className="error-state">
            Couldn't load hold rules. <button className="btn" onClick={load}>Retry</button>
          </div>
        )}
        {!rules && !error && <div className="skeleton" style={{ height: "8rem" }} />}
        {rules && (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>State</th>
                  <th>Nominal Days</th>
                  <th>Allowed Variance</th>
                  <th>Effective From</th>
                  <th>Active</th>
                  {isAdmin && <th></th>}
                </tr>
              </thead>
              <tbody>
                {rules.map((rule) => (
                  <tr key={rule.id}>
                    <td>{rule.state}</td>
                    <td>
                      {isAdmin ? (
                        <input
                          type="number"
                          min={0}
                          style={{ width: "5rem" }}
                          value={editing[rule.id] ?? String(rule.nominal_business_days)}
                          onChange={(e) => setEditing((prev) => ({ ...prev, [rule.id]: e.target.value }))}
                        />
                      ) : (
                        rule.nominal_business_days
                      )}
                    </td>
                    <td>±{rule.allowed_variance_days}</td>
                    <td>{rule.effective_from}</td>
                    <td>{rule.active ? "Yes" : "No"}</td>
                    {isAdmin && (
                      <td>
                        <button
                          type="button"
                          className="btn"
                          disabled={editing[rule.id] === undefined || saving === rule.id}
                          onClick={() => save(rule)}
                        >
                          {saving === rule.id ? "Saving…" : "Save"}
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
