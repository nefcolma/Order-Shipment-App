import { useState } from "react";
import { Outlet } from "react-router-dom";
import { useSmartAccess } from "../context/SmartAccessContext";
import BrandLogos from "./BrandLogos";
import ThemeToggle from "./ThemeToggle";
import SidebarNavItem, { type SidebarNavItemDef } from "./SidebarNavGroup";
import { HomeIcon, TruckIcon, LogoutIcon, ViewOnlyIcon } from "./icons";

// Mirrors the staff Layout's own Shipments dropdown (2026-08-28) — same
// TruckIcon swap (distinct from Inventory's PackageIcon, which this realm
// doesn't even have) and same sidebar-driven tab navigation replacing the
// page's old bottom sheet-tab strip.
const SHIPMENTS_TABS = [
  { tabKey: "for-shipping", to: "/smart-access/shipments-dashboard?tab=for-shipping", label: "For Shipping" },
  { tabKey: "shipped", to: "/smart-access/shipments-dashboard?tab=shipped", label: "Shipped" },
  { tabKey: "removed-cancelled", to: "/smart-access/shipments-dashboard?tab=removed-cancelled", label: "Removed/Cancelled" },
];

const NAV_ITEMS: SidebarNavItemDef[] = [
  { to: "/smart-access/home", label: "Dashboard", icon: HomeIcon },
  { to: "/smart-access/shipments-dashboard", label: "Shipments", icon: TruckIcon, children: SHIPMENTS_TABS },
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
          {!collapsed && <BrandLogos />}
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
            <SidebarNavItem key={item.to} item={item} collapsed={collapsed} />
          ))}
        </nav>
        <div className="sidebar-footer stack">
          {collapsed ? (
            <>
              <div className="sidebar-avatar sidebar-avatar-muted" title="Smart Access · View only">
                <ViewOnlyIcon />
              </div>
              <ThemeToggle variant="icon" />
              <button type="button" className="sidebar-icon-btn" onClick={() => logout()} title="Log out" aria-label="Log out">
                <LogoutIcon />
              </button>
            </>
          ) : (
            <>
              <div className="micro-copy">Smart Access · View only</div>
              <ThemeToggle />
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
