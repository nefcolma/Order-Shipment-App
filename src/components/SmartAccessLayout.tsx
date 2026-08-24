import { NavLink, Outlet } from "react-router-dom";
import { useSmartAccess } from "../context/SmartAccessContext";

export default function SmartAccessLayout() {
  const { logout } = useSmartAccess();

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
        <div className="row" style={{ gap: "1.5rem" }}>
          <span style={{ fontWeight: 700 }}>Smart Cremation — Smart Access</span>
          <nav className="row">
            <NavLink to="/smart-access/home" className={({ isActive }) => `btn${isActive ? " btn-primary" : ""}`}>
              Home
            </NavLink>
            <NavLink to="/smart-access/shipments-dashboard" className={({ isActive }) => `btn${isActive ? " btn-primary" : ""}`}>
              Shipments Dashboard
            </NavLink>
          </nav>
        </div>
        <div className="row">
          <span className="ui-label">View only</span>
          <button type="button" className="btn" onClick={() => logout()}>
            Log out
          </button>
        </div>
      </header>
      <main style={{ padding: "1.5rem" }}>
        <Outlet />
      </main>
    </div>
  );
}
