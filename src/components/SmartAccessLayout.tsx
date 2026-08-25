import { useState } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { useSmartAccess } from "../context/SmartAccessContext";
import { HomeIcon, ShipmentsIcon, LogoutIcon, ViewOnlyIcon } from "./icons";

const NAV_ITEMS = [
  { to: "/smart-access/home", label: "Home", icon: HomeIcon },
  { to: "/smart-access/shipments-dashboard", label: "Shipments Dashboard", icon: ShipmentsIcon },
];

const COLLAPSE_STORAGE_KEY = "osa_smart_access_sidebar_collapsed";

// Same sidebar shell/classes as the staff Layout (app-shell/sidebar/
// sidebar-nav/sidebar-link/sidebar-footer/main-content), including the
// same icon-rail collapse behavior, per the standing cross-realm parity
// rule — only the nav items differ (no CET Uploads/Report History/Smart
// Charges/Anomalies/Admin section, since none of those exist in this
// read-only realm) and there's no individual user identity to abbreviate
// into initials, so the collapsed footer shows a plain "view only" mark
// instead of an avatar.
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
      <aside className={`sidebar${collapsed ? " sidebar-collapsed" : ""}`}>
        <div className="sidebar-brand-row">
          {!collapsed && <div className="sidebar-brand">Smart Cremation</div>}
          <button
            type="button"
            className="sidebar-toggle"
            onClick={toggleCollapsed}
            aria-label={collapsed ? "Show sidebar" : "Hide sidebar"}
            title={collapsed ? "Show sidebar" : "Hide sidebar"}
          >
            {collapsed ? "»" : "«"}
          </button>
        </div>
        <nav className="sidebar-nav">
          {NAV_ITEMS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) => `sidebar-link${isActive ? " active" : ""}`}
              title={collapsed ? item.label : undefined}
            >
              <item.icon />
              {!collapsed && <span>{item.label}</span>}
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-footer stack">
          {collapsed ? (
            <>
              <div className="sidebar-avatar sidebar-avatar-muted" title="Smart Access · View only">
                <ViewOnlyIcon />
              </div>
              <button type="button" className="sidebar-icon-btn" onClick={() => logout()} title="Log out" aria-label="Log out">
                <LogoutIcon />
              </button>
            </>
          ) : (
            <>
              <div className="micro-copy">Smart Access · View only</div>
              <button type="button" className="btn" onClick={() => logout()}>
                Log out
              </button>
            </>
          )}
        </div>
      </aside>
      <main className="main-content">
        <Outlet />
      </main>
    </div>
  );
}
