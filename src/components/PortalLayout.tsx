import { Outlet } from "react-router-dom";
import ThemeToggle from "./ThemeToggle";

// Purely anonymous shell now — no login/registration exists in this realm
// any more (see CLAUDE.md's customer-portal decommission note), so there's
// no auth state to branch on here at all.
export default function PortalLayout() {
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
        <span style={{ fontWeight: 700 }}>Smart Cremation Tracking</span>
        <ThemeToggle />
      </header>
      <main style={{ padding: "1.5rem", maxWidth: "40rem", margin: "0 auto" }}>
        <Outlet />
      </main>
    </div>
  );
}
