import { NavLink, Outlet } from "react-router-dom";
import { useAuth } from "../context/AuthContext";

const NAV_ITEMS = [
  { to: "/dashboard", label: "Dashboard" },
  { to: "/imports", label: "CET Uploads" },
  { to: "/orders", label: "Orders" },
  { to: "/ship-queue", label: "Ship Queue" },
  { to: "/shipping-batches", label: "Shipping Batches" },
  { to: "/shipments-dashboard", label: "Shipments Dashboard" },
  { to: "/anomalies", label: "Anomalies" },
];

const ADMIN_NAV_ITEMS = [
  { to: "/admin/hold-rules", label: "Hold Rules" },
  { to: "/admin/users", label: "Users" },
  { to: "/admin/audit-log", label: "Audit Log" },
];

export default function Layout() {
  const { user, logout } = useAuth();

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar-brand">Smart Cremation</div>
        <nav className="sidebar-nav">
          {NAV_ITEMS.map((item) => (
            <NavLink key={item.to} to={item.to} className={({ isActive }) => `sidebar-link${isActive ? " active" : ""}`}>
              {item.label}
            </NavLink>
          ))}
          {user?.role === "ADMIN" && (
            <>
              <div className="micro-copy" style={{ padding: "0.75rem 0.5rem 0.25rem" }}>
                ADMIN
              </div>
              {ADMIN_NAV_ITEMS.map((item) => (
                <NavLink key={item.to} to={item.to} className={({ isActive }) => `sidebar-link${isActive ? " active" : ""}`}>
                  {item.label}
                </NavLink>
              ))}
            </>
          )}
        </nav>
        <div className="sidebar-footer stack">
          <div>
            <div style={{ fontWeight: 500 }}>{user?.name}</div>
            <div className="micro-copy">
              {user?.email} · {user?.role}
            </div>
          </div>
          <NavLink to="/account" className={({ isActive }) => `sidebar-link${isActive ? " active" : ""}`} style={{ padding: "0.4rem 0.5rem" }}>
            Account settings
          </NavLink>
          <button type="button" className="btn" onClick={() => logout()}>
            Log out
          </button>
        </div>
      </aside>
      <main className="main-content">
        <Outlet />
      </main>
    </div>
  );
}
