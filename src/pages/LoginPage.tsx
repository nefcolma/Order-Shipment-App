import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { api, ApiError } from "../lib/api";

export default function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const [mode, setMode] = useState<"login" | "setup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleLogin(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await login(email, password);
      navigate("/dashboard");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  async function handleBootstrap(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await api.post("/auth/bootstrap", { name, email, password });
      await login(email, password);
      navigate("/dashboard");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "var(--color-bg)" }}>
      <div className="card" style={{ width: "24rem" }}>
        <h1 style={{ fontSize: "1.5rem", marginBottom: "0.25rem" }}>Smart Cremation</h1>
        <p className="ui-label" style={{ marginBottom: "1.5rem" }}>Order Management &amp; Shipment App</p>

        {error && <div className="banner banner-error">{error}</div>}

        {mode === "login" ? (
          <form onSubmit={handleLogin}>
            <div className="field">
              <label htmlFor="email">Email</label>
              <input id="email" type="email" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="password">Password</label>
              <input id="password" type="password" required value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
            <button type="submit" className="btn btn-primary" style={{ width: "100%" }} disabled={loading}>
              {loading ? "Signing in…" : "Sign in"}
            </button>
            <p className="micro-copy" style={{ marginTop: "1rem" }}>
              No account yet?{" "}
              <a
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  setMode("setup");
                  setError(null);
                }}
              >
                Set up the first admin account
              </a>
            </p>
          </form>
        ) : (
          <form onSubmit={handleBootstrap}>
            <p className="micro-copy" style={{ marginBottom: "1rem" }}>
              This only works once — before any account exists. If an admin account already exists, use sign-in instead.
            </p>
            <div className="field">
              <label htmlFor="name">Name</label>
              <input id="name" required autoFocus value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="setup-email">Email</label>
              <input id="setup-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="setup-password">Password (min 12 characters)</label>
              <input
                id="setup-password"
                type="password"
                required
                minLength={12}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <button type="submit" className="btn btn-primary" style={{ width: "100%" }} disabled={loading}>
              {loading ? "Creating…" : "Create admin account"}
            </button>
            <p className="micro-copy" style={{ marginTop: "1rem" }}>
              <a
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  setMode("login");
                  setError(null);
                }}
              >
                Back to sign-in
              </a>
            </p>
          </form>
        )}
      </div>
    </div>
  );
}
