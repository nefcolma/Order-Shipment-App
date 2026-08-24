import { useState } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { useAuth } from "../context/AuthContext";

const NAV_ITEMS = [
  { to: "/home", label: "Home" },
  { to: "/shipments-dashboard", label: "Shipments Dashboard" },
  { to: "/report-history", label: "Report History" },
  { to: "/smart-charges", label: "Smart Charges" },
  { to: "/imports", label: "CET Uploads" },
  { to: "/anomalies", label: "Anomalies" },
];

const ADMIN_NAV_ITEMS = [
  { to: "/admin/hold-rules", label: "Hold Rules" },
  { to: "/admin/users", label: "Users" },
  { to: "/admin/audit-log", label: "Audit Log" },
];

const COLLAPSE_STORAGE_KEY = "osa_sidebar_collapsed";

export default function Layout() {
  const { user, logout } = useAuth();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSE_STORAGE_KEY) === "1");

  function toggleCollapsed() {
    setCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem(COLLAPSE_STORAGE_KEY, next ? "1" : "0");
      return next;
    });
  }

  return (
    <div className="app-shell">
      {!collapsed && (
        <aside className="sidebar">
          <div className="sidebar-brand-row">
            <div className="sidebar-brand">Smart Cremation</div>
            <button type="button" className="sidebar-toggle" onClick={toggleCollapsed} aria-label="Hide sidebar" title="Hide sidebar">
              «
            </button>
          </div>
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
      )}
      {collapsed && (
        <button type="button" className="sidebar-expand-btn" onClick={toggleCollapsed} aria-label="Show sidebar" title="Show sidebar">
          »
        </button>
      )}
      <main className="main-content">
        <Outlet />
      </main>
    </div>
  );
}
