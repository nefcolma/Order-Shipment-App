import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { auditEntityLabel, describeAuditChanges } from "../../../worker/lib/auditDetails";

interface AuditEntry {
  id: string;
  user_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  reason: string | null;
  timestamp: string;
  // Who did it (null for system actions) and what changed, as stored.
  user_email: string | null;
  previous_values: string | null;
  new_values: string | null;
}

// Every entity_type used across worker/**/*.ts's recordAudit() calls —
// kept as an explicit list (not derived from loaded data) so the dropdown
// still shows every real category even when the current 500-row window
// happens to contain none of it.
const ENTITY_TYPES = ["ANOMALY", "HOLD_RULE", "IMPORT_BATCH", "INVOICE", "ORDER", "SHIPMENT", "SHIPPING_BATCH", "SMART_ACCESS", "SMART_CHARGE", "SMART_MONTHLY", "USER"] as const;

function matchesSearch(entry: AuditEntry, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    entry.action.toLowerCase().includes(q) ||
    (entry.reason ?? "").toLowerCase().includes(q) ||
    (entry.entity_id ?? "").toLowerCase().includes(q) ||
    (entry.user_email ?? "").toLowerCase().includes(q) ||
    // The recorded values too, so an order number or an address can be searched for.
    (entry.new_values ?? "").toLowerCase().includes(q) ||
    (entry.previous_values ?? "").toLowerCase().includes(q)
  );
}

/** What changed, as a collapsible list of "field: before → after" — empty for entries that recorded no values. */
function AuditDetails({ entry }: { entry: AuditEntry }) {
  const changes = describeAuditChanges(entry.previous_values, entry.new_values);
  if (changes.length === 0) return <span className="muted">—</span>;
  return (
    <details>
      <summary style={{ cursor: "pointer" }}>
        {changes.length} {changes.length === 1 ? "change" : "changes"}
      </summary>
      <ul style={{ margin: "0.35rem 0 0", paddingLeft: "1.1rem" }}>
        {changes.map((c) => (
          <li key={c.field}>
            <strong>{c.field}</strong>:{" "}
            {c.before !== null && (
              <>
                <span className="audit-before">{c.before}</span> →{" "}
              </>
            )}
            <span className="audit-after">{c.after ?? "(removed)"}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

export default function AuditLogPage() {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [error, setError] = useState(false);
  const [entityTypeFilter, setEntityTypeFilter] = useState("ALL");
  const [searchQuery, setSearchQuery] = useState("");

  function load() {
    setError(false);
    api
      .get<AuditEntry[]>("/audit-log?limit=500")
      .then(setEntries)
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
  }, []);

  const filteredEntries = entries?.filter(
    (e) => (entityTypeFilter === "ALL" || e.entity_type === entityTypeFilter) && matchesSearch(e, searchQuery),
  );

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Audit Log</h1>
          <p className="ui-label">Append-only record of every material action taken in the system.</p>
        </div>
      </div>

      <div className="row" style={{ gap: "1rem" }}>
        <label className="row" style={{ gap: "0.4rem", alignItems: "center" }}>
          <span className="ui-label">Event type</span>
          <select
            value={entityTypeFilter}
            onChange={(e) => setEntityTypeFilter(e.target.value)}
            style={{ padding: "0.25rem 0.5rem", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
          >
            <option value="ALL">All</option>
            {ENTITY_TYPES.map((t) => (
              <option key={t} value={t}>
                {t.replaceAll("_", " ")}
              </option>
            ))}
          </select>
        </label>
        <input
          type="search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Search by action, user, reason, order number, address…"
          style={{
            flex: "1 1 16rem",
            minWidth: "14rem",
            maxWidth: "24rem",
            padding: "0.4rem 0.6rem",
            border: "1px solid var(--color-border)",
            borderRadius: "var(--radius-md)",
          }}
        />
        {entries && (
          <span className="ui-label">
            {filteredEntries!.length} of {entries.length} shown
          </span>
        )}
      </div>

      <div className="card">
        {error && (
          <div className="error-state">
            Couldn't load the audit log. <button className="btn" onClick={load}>Retry</button>
          </div>
        )}
        {!entries && !error && <div className="skeleton" style={{ height: "10rem" }} />}
        {entries && entries.length === 0 && <div className="empty-state">Nothing recorded yet.</div>}
        {entries && entries.length > 0 && filteredEntries!.length === 0 && (
          <div className="empty-state">No entries match this filter.</div>
        )}
        {filteredEntries && filteredEntries.length > 0 && (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Timestamp</th>
                  <th>Event type</th>
                  <th>Action</th>
                  <th>By</th>
                  <th>Entity</th>
                  <th>Reason</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {filteredEntries.map((e) => (
                  <tr key={e.id}>
                    <td>{new Date(e.timestamp).toLocaleString()}</td>
                    <td>{e.entity_type.replaceAll("_", " ")}</td>
                    <td>{e.action}</td>
                    <td>{e.user_email ?? "System"}</td>
                    <td title={e.entity_id ?? undefined}>{auditEntityLabel(e)}</td>
                    <td style={{ whiteSpace: "normal" }}>{e.reason ?? "—"}</td>
                    <td style={{ whiteSpace: "normal" }}>
                      <AuditDetails entry={e} />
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
