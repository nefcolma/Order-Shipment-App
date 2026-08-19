import { useEffect, useState } from "react";
import { api } from "../../lib/api";

interface AuditEntry {
  id: string;
  user_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  reason: string | null;
  timestamp: string;
}

export default function AuditLogPage() {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [error, setError] = useState(false);

  function load() {
    setError(false);
    api
      .get<AuditEntry[]>("/audit-log?limit=200")
      .then(setEntries)
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
  }, []);

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Audit Log</h1>
          <p className="ui-label">Append-only record of every material action taken in the system.</p>
        </div>
      </div>

      <div className="card">
        {error && (
          <div className="error-state">
            Couldn't load the audit log. <button className="btn" onClick={load}>Retry</button>
          </div>
        )}
        {!entries && !error && <div className="skeleton" style={{ height: "10rem" }} />}
        {entries && entries.length === 0 && <div className="empty-state">Nothing recorded yet.</div>}
        {entries && entries.length > 0 && (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Timestamp</th>
                  <th>Action</th>
                  <th>Entity</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => (
                  <tr key={e.id}>
                    <td>{new Date(e.timestamp).toLocaleString()}</td>
                    <td>{e.action}</td>
                    <td>
                      {e.entity_type}
                      {e.entity_id ? ` · ${e.entity_id.slice(0, 8)}…` : ""}
                    </td>
                    <td style={{ whiteSpace: "normal" }}>{e.reason ?? "—"}</td>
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
