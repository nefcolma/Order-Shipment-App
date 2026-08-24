import { NavLink, Outlet } from "react-router-dom";
import { useSmartAccess } from "../context/SmartAccessContext";

const NAV_ITEMS = [
  { to: "/smart-access/home", label: "Home" },
  { to: "/smart-access/shipments-dashboard", label: "Shipments Dashboard" },
];

// Same sidebar shell/classes as the staff Layout (app-shell/sidebar/
// sidebar-nav/sidebar-link/sidebar-footer/main-content) per explicit user
// instruction that this should look identical to the admin panel, not a
// top-nav header — only the nav items differ (no CET Uploads/Report
// History/Smart Charges/Anomalies/Admin section, since none of those exist
// in this read-only realm) and there's no individual user identity to show
// in the footer, just the "view only" reminder.
export default function SmartAccessLayout() {
  const { logout } = useSmartAccess();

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
        </nav>
        <div className="sidebar-footer stack">
          <div className="micro-copy">Smart Access · View only</div>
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
