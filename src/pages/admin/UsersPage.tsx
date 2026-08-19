import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError } from "../../lib/api";

interface AppUser {
  id: string;
  name: string;
  email: string;
  role: "OPERATIONS" | "ADMIN";
  active: number;
  last_login_at: string | null;
}

export default function UsersPage() {
  const [users, setUsers] = useState<AppUser[] | null>(null);
  const [error, setError] = useState(false);

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<"OPERATIONS" | "ADMIN">("OPERATIONS");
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
      await api.post("/admin/users", { name, email, password, role });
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
            <input required value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Email</label>
            <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Password (min 12 chars)</label>
            <input type="password" required minLength={12} value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Role</label>
            <select value={role} onChange={(e) => setRole(e.target.value as "OPERATIONS" | "ADMIN")}>
              <option value="OPERATIONS">Operations</option>
              <option value="ADMIN">Admin</option>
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
                {users.map((u) => (
                  <tr key={u.id}>
                    <td>{u.name}</td>
                    <td>{u.email}</td>
                    <td>{u.role}</td>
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
