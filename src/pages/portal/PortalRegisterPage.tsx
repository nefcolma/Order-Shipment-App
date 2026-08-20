import { useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useCustomerAuth } from "../../context/CustomerAuthContext";
import { ApiError } from "../../lib/api";

export default function PortalRegisterPage() {
  const { register } = useCustomerAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [contractNumber, setContractNumber] = useState(params.get("contract_number") ?? "");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await register(email, password, name, contractNumber.trim() || undefined);
      navigate("/portal");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="card" style={{ maxWidth: "24rem", margin: "2rem auto" }}>
      <h1 style={{ fontSize: "1.5rem", marginBottom: "0.25rem" }}>Create account</h1>
      <p className="ui-label" style={{ marginBottom: "1.5rem" }}>Register to see the details of your orders.</p>

      {error && <div className="banner banner-error">{error}</div>}

      <form onSubmit={handleSubmit}>
        <div className="field">
          <label htmlFor="name">Name</label>
          <input id="name" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="email">Email</label>
          <input id="email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="password">Password (minimum 12 characters)</label>
          <input id="password" type="password" required minLength={12} value={password} onChange={(e) => setPassword(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="contract-number">Order Number (optional)</label>
          <input
            id="contract-number"
            value={contractNumber}
            onChange={(e) => setContractNumber(e.target.value)}
            placeholder="Link an order to your account"
          />
        </div>
        <button type="submit" className="btn btn-primary" style={{ width: "100%" }} disabled={loading}>
          {loading ? "Creating…" : "Create account"}
        </button>
      </form>

      <p className="micro-copy" style={{ marginTop: "1rem" }}>
        Already have an account? <Link to="/portal/login">Sign in</Link>
      </p>
    </div>
  );
}
