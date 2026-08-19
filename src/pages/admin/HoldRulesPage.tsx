import { useEffect, useState } from "react";
import { api, ApiError } from "../../lib/api";

interface HoldRule {
  id: string;
  state: string;
  nominal_business_days: number;
  allowed_variance_days: number;
  active: number;
  effective_from: string;
}

export default function HoldRulesPage() {
  const [rules, setRules] = useState<HoldRule[] | null>(null);
  const [error, setError] = useState(false);
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  function load() {
    setError(false);
    api
      .get<HoldRule[]>("/admin/hold-rules")
      .then(setRules)
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
  }, []);

  async function save(rule: HoldRule) {
    const raw = editing[rule.id];
    if (raw === undefined) return;
    const days = Number(raw);
    if (!Number.isFinite(days) || days < 0) {
      setSaveError("Nominal business days must be a non-negative number.");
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
            Nominal business-day hold period per state. Changing a rule doesn't recalculate existing orders — each order
            snapshots the rule that applied when it was imported.
          </p>
        </div>
      </div>

      {saveError && <div className="banner banner-error">{saveError}</div>}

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
                  <th>Nominal Business Days</th>
                  <th>Allowed Variance</th>
                  <th>Effective From</th>
                  <th>Active</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {rules.map((rule) => (
                  <tr key={rule.id}>
                    <td>{rule.state}</td>
                    <td>
                      <input
                        type="number"
                        min={0}
                        style={{ width: "5rem" }}
                        value={editing[rule.id] ?? String(rule.nominal_business_days)}
                        onChange={(e) => setEditing((prev) => ({ ...prev, [rule.id]: e.target.value }))}
                      />
                    </td>
                    <td>±{rule.allowed_variance_days}</td>
                    <td>{rule.effective_from}</td>
                    <td>{rule.active ? "Yes" : "No"}</td>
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
