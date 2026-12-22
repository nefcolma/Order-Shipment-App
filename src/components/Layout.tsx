import { useState } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import BrandLogos from "./BrandLogos";
import ThemeToggle from "./ThemeToggle";
import SidebarNavItem, { type SidebarNavItemDef } from "./SidebarNavGroup";
import {
  HomeIcon,
  TruckIcon,
  ReportHistoryIcon,
  SmartChargesIcon,
  UploadIcon,
  AnomaliesIcon,
  HoldRulesIcon,
  UsersIcon,
  AuditLogIcon,
  SettingsIcon,
  LogoutIcon,
  TrashIcon,
  PackageIcon,
  InvoiceIcon,
  MonthlyNumbersIcon,
} from "./icons";

// "Shipments" is the one item that renders as a collapsible sidebar
// dropdown (SidebarNavGroup.tsx) instead of a plain link — clicking it
// both navigates to For Shipping (the page's own default when no `?tab=`
// is present) and reveals these as sub-links, per explicit 2026-08-28
// request to move tab-switching out of the page's own bottom sheet-tab
// strip (removed from ShipmentsDashboardPage.tsx) and into the nav.
//
// "Invoices" joined this group 2026-09-07 (explicit request: "que se
// despliegue al abrir el modal [de Shipments]") even though it's a
// genuinely separate route (`/invoices`, its own top-level page), not
// another `?tab=` on `/shipments-dashboard` like the first 3 — supported
// by SidebarNavGroup.tsx's per-child pathname-vs-tab matching. It keeps
// its own icon-free plain-link rendering like every other sub-item; no
// longer a top-level NAV_ITEMS entry.
//
// "Add Order" joined 2026-09-08 the same way, as the *first* child
// (explicit request: shown before "For Shipping") — a manual order-entry
// tool for a real order that's simply missing from the app (never came
// through a CET/Masterlist import). Own route (`/add-order`), same
// distinct-pathname-child mechanism Invoices already proved.
const SHIPMENTS_CHILDREN = [
  { tabKey: "add-order", to: "/add-order", label: "Add Order" },
  { tabKey: "for-shipping", to: "/shipments-dashboard?tab=for-shipping", label: "For Shipping" },
  { tabKey: "shipped", to: "/shipments-dashboard?tab=shipped", label: "Shipped" },
  { tabKey: "removed-cancelled", to: "/shipments-dashboard?tab=removed-cancelled", label: "Removed/Cancelled" },
  { tabKey: "invoices", to: "/invoices", label: "Invoices" },
];

const NAV_ITEMS: SidebarNavItemDef[] = [
  { to: "/home", label: "Dashboard", icon: HomeIcon },
  // TruckIcon, not the old box-shaped ShipmentsIcon — that one looked too
  // close to Inventory's PackageIcon in the sidebar (both cube outlines);
  // reused from the Dashboard's own "Awaiting tracking number" KPI card.
  { to: "/shipments-dashboard", label: "Shipments", icon: TruckIcon, children: SHIPMENTS_CHILDREN },
  { to: "/report-history", label: "Report History", icon: ReportHistoryIcon },
  { to: "/smart-charges", label: "Smart Charges", icon: SmartChargesIcon },
  // Read-only stock lookup for one specific piece ("Smartbook"), read live
  // from Odoo (worker/lib/odoo.ts) — see 2026-08-28 note in CLAUDE.md.
  { to: "/inventory", label: "Inventory", icon: PackageIcon },
  { to: "/imports", label: "CET Uploads", icon: UploadIcon },
  { to: "/anomalies", label: "Anomalies", icon: AnomaliesIcon },
  // Not under ADMIN below — restoring is open to any staff, matching the
  // delete button itself (POST /:orderId/soft-delete has no role gate,
  // since it's reversible — see worker/routes/orders.ts).
  { to: "/deleted-orders", label: "Deleted Orders", icon: TrashIcon },
  // Also not under ADMIN — explicit 2026-08-27 request: any staff can see
  // the current per-state hold periods, confirmed read-only (not
  // editable) for non-Admin via AskUserQuestion. HoldRulesPage itself
  // hides the Save controls for a non-Admin viewer; the PATCH endpoint
  // stays ADMIN-only server-side regardless (worker/routes/admin/holdRules.ts).
  { to: "/admin/hold-rules", label: "Hold Rules", icon: HoldRulesIcon },
];

// Billing (2026-10-20): weekly invoices per Smart location. Shown to Admins and
// to the restricted Billing profile only (worker/routes/billing.ts).
const BILLING_ITEM: SidebarNavItemDef = { to: "/billing", label: "Billing", icon: InvoiceIcon };

// Urns per month / quarter for the Smart rebates (2026-12-22) — Admins, and the
// Billing profile read-only (worker/routes/smartMonthly.ts).
const MONTHLY_ITEM: SidebarNavItemDef = { to: "/smart-monthly", label: "Monthly Numbers", icon: MonthlyNumbersIcon };

// The restricted Billing profile sees its own section, the three Shipments
// tabs (For Shipping and Removed/Cancelled read-only; Shipped with the few
// edits the owner allowed) and Report History (view and download only, 2026-10-23).
// No Add Order and no Odoo Invoices page.
const BILLING_PROFILE_NAV_ITEMS: SidebarNavItemDef[] = [
  BILLING_ITEM,
  MONTHLY_ITEM,
  {
    to: "/shipments-dashboard",
    label: "Shipments",
    icon: TruckIcon,
    children: SHIPMENTS_CHILDREN.filter((c) => c.tabKey === "for-shipping" || c.tabKey === "shipped" || c.tabKey === "removed-cancelled"),
  },
  { to: "/report-history", label: "Report History", icon: ReportHistoryIcon },
];

const ADMIN_NAV_ITEMS = [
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

  const restricted = user?.accessProfile === "BILLING";
  const navItems: SidebarNavItemDef[] = restricted
    ? BILLING_PROFILE_NAV_ITEMS
    : user?.role === "ADMIN"
      ? [NAV_ITEMS[0]!, NAV_ITEMS[1]!, BILLING_ITEM, MONTHLY_ITEM, ...NAV_ITEMS.slice(2)]
      : NAV_ITEMS;
  const roleLabel = restricted ? "BILLING" : user?.role;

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
          {navItems.map((item) => (
            <SidebarNavItem key={item.to} item={item} collapsed={collapsed} />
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
                <SidebarNavItem key={item.to} item={item} collapsed={collapsed} />
              ))}
            </>
          )}
        </nav>
        <div className="sidebar-footer stack">
          {collapsed ? (
            <>
              <div className="sidebar-avatar" title={`${user?.name} · ${user?.email} · ${roleLabel}`}>
                {user ? getInitials(user.name) : "?"}
              </div>
              <NavLink to="/account" className="sidebar-icon-btn" title="Account settings">
                <SettingsIcon />
              </NavLink>
              <ThemeToggle variant="icon" />
              <button type="button" className="sidebar-icon-btn" onClick={() => logout()} title="Log out" aria-label="Log out">
                <LogoutIcon />
              </button>
            </>
          ) : (
            <>
              <div>
                <div style={{ fontWeight: 500 }}>{user?.name}</div>
                <div className="micro-copy">
                  {user?.email} · {roleLabel}
                </div>
              </div>
              <ThemeToggle />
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
