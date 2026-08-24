import { useState } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { useSmartAccess } from "../context/SmartAccessContext";

const NAV_ITEMS = [
  { to: "/smart-access/home", label: "Home" },
  { to: "/smart-access/shipments-dashboard", label: "Shipments Dashboard" },
];

const COLLAPSE_STORAGE_KEY = "osa_smart_access_sidebar_collapsed";

// Same sidebar shell/classes as the staff Layout (app-shell/sidebar/
// sidebar-nav/sidebar-link/sidebar-footer/main-content), including the
// same collapse toggle, per the standing cross-realm parity rule — only
// the nav items differ (no CET Uploads/Report History/Smart Charges/
// Anomalies/Admin section, since none of those exist in this read-only
// realm) and there's no individual user identity to show in the footer,
// just the "view only" reminder.
export default function SmartAccessLayout() {
  const { logout } = useSmartAccess();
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
          </nav>
          <div className="sidebar-footer stack">
            <div className="micro-copy">Smart Access · View only</div>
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
