import { useState } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import {
  HomeIcon,
  ShipmentsIcon,
  ReportHistoryIcon,
  SmartChargesIcon,
  UploadIcon,
  AnomaliesIcon,
  HoldRulesIcon,
  UsersIcon,
  AuditLogIcon,
  SettingsIcon,
  LogoutIcon,
} from "./icons";

const NAV_ITEMS = [
  { to: "/home", label: "Home", icon: HomeIcon },
  { to: "/shipments-dashboard", label: "Shipments Dashboard", icon: ShipmentsIcon },
  { to: "/report-history", label: "Report History", icon: ReportHistoryIcon },
  { to: "/smart-charges", label: "Smart Charges", icon: SmartChargesIcon },
  { to: "/imports", label: "CET Uploads", icon: UploadIcon },
  { to: "/anomalies", label: "Anomalies", icon: AnomaliesIcon },
];

const ADMIN_NAV_ITEMS = [
  { to: "/admin/hold-rules", label: "Hold Rules", icon: HoldRulesIcon },
  { to: "/admin/users", label: "Users", icon: UsersIcon },
  { to: "/admin/audit-log", label: "Audit Log", icon: AuditLogIcon },
  { to: "/admin/masterlist-import", label: "Masterlist Backfill", icon: UploadIcon },
];

const COLLAPSE_STORAGE_KEY = "osa_sidebar_collapsed";

/** "Neftali" -> "N", "Neftali Reyes" -> "NR" — single initial for a single-word name, matching the user's own example. */
function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 1).toUpperCase();
  return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
}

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
          {user?.role === "ADMIN" && (
            <>
              {collapsed ? (
                <div className="sidebar-divider" />
              ) : (
                <div className="micro-copy" style={{ padding: "0.75rem 0.5rem 0.25rem" }}>
                  ADMIN
                </div>
              )}
              {ADMIN_NAV_ITEMS.map((item) => (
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
            </>
          )}
        </nav>
        <div className="sidebar-footer stack">
          {collapsed ? (
            <>
              <div className="sidebar-avatar" title={`${user?.name} · ${user?.email} · ${user?.role}`}>
                {user ? getInitials(user.name) : "?"}
              </div>
              <NavLink to="/account" className="sidebar-icon-btn" title="Account settings">
                <SettingsIcon />
              </NavLink>
              <button type="button" className="sidebar-icon-btn" onClick={() => logout()} title="Log out" aria-label="Log out">
                <LogoutIcon />
              </button>
            </>
          ) : (
            <>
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
