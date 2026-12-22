import type { ReactNode } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { AuthProvider, useAuth } from "./context/AuthContext";
import { SmartAccessProvider, useSmartAccess } from "./context/SmartAccessContext";
import Layout from "./components/Layout";
import PortalLayout from "./components/PortalLayout";
import SmartAccessLayout from "./components/SmartAccessLayout";
import LoginPage from "./pages/LoginPage";
import HomePage from "./pages/HomePage";
import ShipmentsDashboardPage from "./pages/ShipmentsDashboardPage";
import ReportHistoryPage from "./pages/ReportHistoryPage";
import SmartChargesPage from "./pages/SmartChargesPage";
import InventoryPage from "./pages/InventoryPage";
import InvoicesPage from "./pages/InvoicesPage";
import BillingPage from "./pages/BillingPage";
import BillingInvoicePage from "./pages/BillingInvoicePage";
import SmartMonthlyPage from "./pages/SmartMonthlyPage";
import AddOrderPage from "./pages/AddOrderPage";
import AnomaliesPage from "./pages/AnomaliesPage";
import ImportsPage from "./pages/ImportsPage";
import DeletedOrdersPage from "./pages/admin/DeletedOrdersPage";
import AccountSettingsPage from "./pages/AccountSettingsPage";
import HoldRulesPage from "./pages/admin/HoldRulesPage";
import UsersPage from "./pages/admin/UsersPage";
import AuditLogPage from "./pages/admin/AuditLogPage";
import MasterlistImportPage from "./pages/admin/MasterlistImportPage";
import TrackPage from "./pages/portal/TrackPage";
import SmartAccessLoginPage from "./pages/smart-access/SmartAccessLoginPage";
import SmartAccessHomePage from "./pages/smart-access/SmartAccessHomePage";
import SmartAccessShipmentsDashboardPage from "./pages/smart-access/SmartAccessShipmentsDashboardPage";

function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <div className="ui-label">Loading…</div>
      </div>
    );
  }
  if (!user) return <Navigate to="/login" replace />;
  return <>{children}</>;
}

/**
 * The restricted Billing profile (users.access_profile) only sees the Billing
 * section, Monthly Numbers (read-only), the Shipments tabs, Report History (view/download) and its own account page. This keeps its screens
 * tidy — the real enforcement is server-side (worker/lib/accessProfile.ts).
 */
function ProfileGate({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const { pathname } = useLocation();
  if (user?.accessProfile === "BILLING") {
    const allowed =
      pathname === "/billing" ||
      pathname.startsWith("/billing/") ||
      pathname === "/smart-monthly" ||
      pathname === "/shipments-dashboard" ||
      pathname === "/report-history" ||
      pathname === "/account";
    if (!allowed) return <Navigate to="/billing" replace />;
  }
  return <>{children}</>;
}

function HomeRedirect() {
  const { user } = useAuth();
  return <Navigate to={user?.accessProfile === "BILLING" ? "/billing" : "/home"} replace />;
}

/** Billing and Monthly Numbers: Admins and the Billing profile only. */
function RequireBillingAccess({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  if (user?.role !== "ADMIN" && user?.accessProfile !== "BILLING") return <Navigate to="/home" replace />;
  return <>{children}</>;
}

function RequireAdmin({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  if (user?.role !== "ADMIN") return <Navigate to="/home" replace />;
  return <>{children}</>;
}

function RequireSmartAccess({ children }: { children: ReactNode }) {
  const { authenticated, loading } = useSmartAccess();
  if (loading) {
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <div className="ui-label">Loading…</div>
      </div>
    );
  }
  if (!authenticated) return <Navigate to="/smart-access" replace />;
  return <>{children}</>;
}

export default function App() {
  return (
    <AuthProvider>
      <SmartAccessProvider>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/smart-access" element={<SmartAccessLoginPage />} />
          <Route
            element={
              <RequireSmartAccess>
                <SmartAccessLayout />
              </RequireSmartAccess>
            }
          >
            <Route path="/smart-access/home" element={<SmartAccessHomePage />} />
            <Route path="/smart-access/shipments-dashboard" element={<SmartAccessShipmentsDashboardPage />} />
          </Route>
          <Route element={<PortalLayout />}>
            <Route path="/track" element={<TrackPage />} />
          </Route>
          <Route
            element={
              <RequireAuth>
                <ProfileGate>
                  <Layout />
                </ProfileGate>
              </RequireAuth>
            }
          >
            <Route path="/" element={<HomeRedirect />} />
            <Route
              path="/billing"
              element={
                <RequireBillingAccess>
                  <BillingPage />
                </RequireBillingAccess>
              }
            />
            <Route
              path="/billing/:invoiceId"
              element={
                <RequireBillingAccess>
                  <BillingInvoicePage />
                </RequireBillingAccess>
              }
            />
            <Route
              path="/smart-monthly"
              element={
                <RequireBillingAccess>
                  <SmartMonthlyPage />
                </RequireBillingAccess>
              }
            />
            <Route path="/home" element={<HomePage />} />
            <Route path="/shipments-dashboard" element={<ShipmentsDashboardPage />} />
            <Route path="/report-history" element={<ReportHistoryPage />} />
            <Route path="/smart-charges" element={<SmartChargesPage />} />
            <Route path="/inventory" element={<InventoryPage />} />
            <Route path="/invoices" element={<InvoicesPage />} />
            <Route path="/add-order" element={<AddOrderPage />} />
            <Route path="/anomalies" element={<AnomaliesPage />} />
            <Route path="/imports" element={<ImportsPage />} />
            <Route path="/deleted-orders" element={<DeletedOrdersPage />} />
            <Route path="/account" element={<AccountSettingsPage />} />
            {/* Not RequireAdmin — viewing hold periods is open to any
                authenticated staff (2026-08-27 explicit request); the
                page itself renders read-only for non-Admin, and the
                PATCH endpoint stays ADMIN-only server-side regardless. */}
            <Route path="/admin/hold-rules" element={<HoldRulesPage />} />
            <Route
              path="/admin/users"
              element={
                <RequireAdmin>
                  <UsersPage />
                </RequireAdmin>
              }
            />
            <Route
              path="/admin/audit-log"
              element={
                <RequireAdmin>
                  <AuditLogPage />
                </RequireAdmin>
              }
            />
            <Route
              path="/admin/masterlist-import"
              element={
                <RequireAdmin>
                  <MasterlistImportPage />
                </RequireAdmin>
              }
            />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </SmartAccessProvider>
    </AuthProvider>
  );
}
