import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useCustomerAuth } from "../../context/CustomerAuthContext";
import { ApiError } from "../../lib/api";

export default function PortalLoginPage() {
  const { login } = useCustomerAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await login(email, password);
      navigate("/portal");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Algo salió mal. Intenta de nuevo.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="card" style={{ maxWidth: "24rem", margin: "2rem auto" }}>
      <h1 style={{ fontSize: "1.5rem", marginBottom: "0.25rem" }}>Iniciar sesión</h1>
      <p className="ui-label" style={{ marginBottom: "1.5rem" }}>Accede a tu cuenta para ver tus pedidos.</p>

      {error && <div className="banner banner-error">{error}</div>}

      <form onSubmit={handleSubmit}>
        <div className="field">
          <label htmlFor="email">Correo electrónico</label>
          <input id="email" type="email" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="password">Contraseña</label>
          <input id="password" type="password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </div>
        <button type="submit" className="btn btn-primary" style={{ width: "100%" }} disabled={loading}>
          {loading ? "Ingresando…" : "Ingresar"}
        </button>
      </form>

      <p className="micro-copy" style={{ marginTop: "1rem" }}>
        ¿No tienes cuenta? <Link to="/portal/register">Regístrate</Link>
      </p>
    </div>
  );
}
