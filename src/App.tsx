import type { ReactNode } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { AuthProvider, useAuth } from "./context/AuthContext";
import { CustomerAuthProvider, useCustomerAuth } from "./context/CustomerAuthContext";
import { SmartAccessProvider, useSmartAccess } from "./context/SmartAccessContext";
import Layout from "./components/Layout";
import PortalLayout from "./components/PortalLayout";
import SmartAccessLayout from "./components/SmartAccessLayout";
import LoginPage from "./pages/LoginPage";
import HomePage from "./pages/HomePage";
import ShipmentsDashboardPage from "./pages/ShipmentsDashboardPage";
import ReportHistoryPage from "./pages/ReportHistoryPage";
import SmartChargesPage from "./pages/SmartChargesPage";
import AnomaliesPage from "./pages/AnomaliesPage";
import ImportsPage from "./pages/ImportsPage";
import AccountSettingsPage from "./pages/AccountSettingsPage";
import HoldRulesPage from "./pages/admin/HoldRulesPage";
import UsersPage from "./pages/admin/UsersPage";
import AuditLogPage from "./pages/admin/AuditLogPage";
import TrackPage from "./pages/portal/TrackPage";
import PortalLoginPage from "./pages/portal/PortalLoginPage";
import PortalRegisterPage from "./pages/portal/PortalRegisterPage";
import MyOrdersPage from "./pages/portal/MyOrdersPage";
import PortalOrderDetailPage from "./pages/portal/PortalOrderDetailPage";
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

function RequireAdmin({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  if (user?.role !== "ADMIN") return <Navigate to="/home" replace />;
  return <>{children}</>;
}

function RequireCustomerAuth({ children }: { children: ReactNode }) {
  const { customer, loading } = useCustomerAuth();
  if (loading) {
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <div className="ui-label">Cargando…</div>
      </div>
    );
  }
  if (!customer) return <Navigate to="/portal/login" replace />;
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
      <CustomerAuthProvider>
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
            <Route path="/portal/login" element={<PortalLoginPage />} />
            <Route path="/portal/register" element={<PortalRegisterPage />} />
            <Route
              path="/portal"
              element={
                <RequireCustomerAuth>
                  <MyOrdersPage />
                </RequireCustomerAuth>
              }
            />
            <Route
              path="/portal/orders/:orderId"
              element={
                <RequireCustomerAuth>
                  <PortalOrderDetailPage />
                </RequireCustomerAuth>
              }
            />
          </Route>
          <Route
            element={
              <RequireAuth>
                <Layout />
              </RequireAuth>
            }
          >
            <Route path="/" element={<Navigate to="/home" replace />} />
            <Route path="/home" element={<HomePage />} />
            <Route path="/shipments-dashboard" element={<ShipmentsDashboardPage />} />
            <Route path="/report-history" element={<ReportHistoryPage />} />
            <Route path="/smart-charges" element={<SmartChargesPage />} />
            <Route path="/anomalies" element={<AnomaliesPage />} />
            <Route path="/imports" element={<ImportsPage />} />
            <Route path="/account" element={<AccountSettingsPage />} />
            <Route
              path="/admin/hold-rules"
              element={
                <RequireAdmin>
                  <HoldRulesPage />
                </RequireAdmin>
              }
            />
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
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
        </SmartAccessProvider>
      </CustomerAuthProvider>
    </AuthProvider>
  );
}
