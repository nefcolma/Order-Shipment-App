import { Link, Outlet } from "react-router-dom";
import { useCustomerAuth } from "../context/CustomerAuthContext";

export default function PortalLayout() {
  const { customer, logout } = useCustomerAuth();

  return (
    <div style={{ minHeight: "100vh", background: "var(--color-bg)" }}>
      <header
        className="row"
        style={{
          justifyContent: "space-between",
          padding: "1rem 1.5rem",
          background: "var(--color-surface)",
          borderBottom: "1px solid var(--color-border)",
        }}
      >
        <Link to="/track" style={{ fontWeight: 700, textDecoration: "none", color: "var(--color-text)" }}>
          Smart Cremation Tracking
        </Link>
        <div className="row">
          {customer ? (
            <>
              <Link to="/portal" className="btn">
                My Orders
              </Link>
              <span className="ui-label">{customer.email}</span>
              <button type="button" className="btn" onClick={() => logout()}>
                Log out
              </button>
            </>
          ) : (
            <>
              <Link to="/portal/login" className="btn">
                Sign in
              </Link>
              <Link to="/portal/register" className="btn btn-primary">
                Register
              </Link>
            </>
          )}
        </div>
      </header>
      <main style={{ padding: "1.5rem", maxWidth: "40rem", margin: "0 auto" }}>
        <Outlet />
      </main>
    </div>
  );
}
