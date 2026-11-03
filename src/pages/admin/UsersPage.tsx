import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError } from "../../lib/api";
import PasswordInput from "../../components/PasswordInput";
import { clearInvalid, englishInvalid } from "../../lib/formValidation";

interface AppUser {
  id: string;
  name: string;
  email: string;
  role: "OPERATIONS" | "ADMIN";
  access_profile: "BILLING" | null;
  active: number;
  last_login_at: string | null;
}

type StatusFilter = "ACTIVE" | "DISABLED" | "ALL";

const BILLING_LABEL = "Billing (invoices + Shipments)";

export default function UsersPage() {
  const [users, setUsers] = useState<AppUser[] | null>(null);
  const [error, setError] = useState(false);
  // Active by default: disabled accounts (old test accounts, people who left) stay one click away
  // but don't crowd the list; Enable brings one back.
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("ACTIVE");

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  // "BILLING" is not a role: it creates an Operations user restricted to the Billing section and the Shipments tabs (view-only except Shipped).
  const [role, setRole] = useState<"OPERATIONS" | "ADMIN" | "BILLING">("OPERATIONS");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  function load() {
    setError(false);
    api
      .get<AppUser[]>("/admin/users")
      .then(setUsers)
      .catch(() => setError(true));
  }

  useEffect(() => {
    load();
  }, []);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setCreating(true);
    setCreateError(null);
    try {
      await api.post("/admin/users", {
        name,
        email,
        password,
        role: role === "BILLING" ? "OPERATIONS" : role,
        access_profile: role === "BILLING" ? "BILLING" : null,
      });
      setName("");
      setEmail("");
      setPassword("");
      setRole("OPERATIONS");
      load();
    } catch (err) {
      setCreateError(err instanceof ApiError ? err.message : "Could not create user.");
    } finally {
      setCreating(false);
    }
  }

  async function toggleActive(user: AppUser) {
    try {
      await api.patch(`/admin/users/${user.id}`, { active: user.active ? false : true });
      load();
    } catch {
      setCreateError("Could not update user.");
    }
  }

  const activeCount = users?.filter((u) => u.active).length ?? 0;
  const disabledCount = (users?.length ?? 0) - activeCount;
  const visibleUsers = (users ?? []).filter((u) =>
    statusFilter === "ALL" ? true : statusFilter === "ACTIVE" ? Boolean(u.active) : !u.active,
  );
  const filterOptions: Array<{ key: StatusFilter; label: string; count: number }> = [
    { key: "ACTIVE", label: "Active", count: activeCount },
    { key: "DISABLED", label: "Disabled", count: disabledCount },
    { key: "ALL", label: "All", count: users?.length ?? 0 },
  ];

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Users</h1>
          <p className="ui-label">No public registration — admins create every account.</p>
        </div>
      </div>

      <div className="card">
        <h3 style={{ marginBottom: "1rem" }}>Add a user</h3>
        {createError && <div className="banner banner-error">{createError}</div>}
        <form className="row" onSubmit={handleCreate}>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Name</label>
            <input required value={name} onChange={(e) => setName(e.target.value)} onInvalid={englishInvalid} onInput={clearInvalid} />
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Email</label>
            <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} onInvalid={englishInvalid} onInput={clearInvalid} />
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Password (min 12 chars)</label>
            <PasswordInput required minLength={12} value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Role</label>
            <select value={role} onChange={(e) => setRole(e.target.value as "OPERATIONS" | "ADMIN" | "BILLING")}>
              <option value="OPERATIONS">Operations</option>
              <option value="ADMIN">Admin</option>
              <option value="BILLING">{BILLING_LABEL}</option>
            </select>
          </div>
          <button type="submit" className="btn btn-primary" disabled={creating} style={{ alignSelf: "flex-end" }}>
            {creating ? "Creating…" : "Create user"}
          </button>
        </form>
      </div>

      <div className="card">
        {error && (
          <div className="error-state">
            Couldn't load users. <button className="btn" onClick={load}>Retry</button>
          </div>
        )}
        {!users && !error && <div className="skeleton" style={{ height: "6rem" }} />}
        {users && (
          <div className="segmented" role="group" aria-label="Filter users by status">
            {filterOptions.map((o) => (
              <button
                key={o.key}
                type="button"
                className={`segmented-btn${statusFilter === o.key ? " active" : ""}`}
                aria-pressed={statusFilter === o.key}
                onClick={() => setStatusFilter(o.key)}
              >
                {o.label} <span className="segmented-count">{o.count}</span>
              </button>
            ))}
          </div>
        )}
        {users && visibleUsers.length === 0 && (
          <div className="empty-state">
            {statusFilter === "DISABLED" ? "No disabled users." : statusFilter === "ACTIVE" ? "No active users." : "No users."}
          </div>
        )}
        {users && visibleUsers.length > 0 && (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Email</th>
                  <th>Role</th>
                  <th>Active</th>
                  <th>Last login</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {visibleUsers.map((u) => (
                  <tr key={u.id}>
                    <td>{u.name}</td>
                    <td>{u.email}</td>
                    <td>{u.access_profile === "BILLING" ? "BILLING" : u.role}</td>
                    <td>{u.active ? "Yes" : "No"}</td>
                    <td>{u.last_login_at ? new Date(u.last_login_at).toLocaleString() : "Never"}</td>
                    <td>
                      <button type="button" className="btn" onClick={() => toggleActive(u)}>
                        {u.active ? "Disable" : "Enable"}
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
