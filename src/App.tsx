import type { ReactNode } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { AuthProvider, useAuth } from "./context/AuthContext";
import { CustomerAuthProvider, useCustomerAuth } from "./context/CustomerAuthContext";
import Layout from "./components/Layout";
import PortalLayout from "./components/PortalLayout";
import LoginPage from "./pages/LoginPage";
import DashboardPage from "./pages/DashboardPage";
import ShipmentsDashboardPage from "./pages/ShipmentsDashboardPage";
import AnomaliesPage from "./pages/AnomaliesPage";
import ImportsPage from "./pages/ImportsPage";
import OrdersPage from "./pages/OrdersPage";
import ShipQueuePage from "./pages/ShipQueuePage";
import ShippingBatchesPage from "./pages/ShippingBatchesPage";
import AccountSettingsPage from "./pages/AccountSettingsPage";
import HoldRulesPage from "./pages/admin/HoldRulesPage";
import UsersPage from "./pages/admin/UsersPage";
import AuditLogPage from "./pages/admin/AuditLogPage";
import TrackPage from "./pages/portal/TrackPage";
import PortalLoginPage from "./pages/portal/PortalLoginPage";
import PortalRegisterPage from "./pages/portal/PortalRegisterPage";
import MyOrdersPage from "./pages/portal/MyOrdersPage";
import PortalOrderDetailPage from "./pages/portal/PortalOrderDetailPage";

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
  if (user?.role !== "ADMIN") return <Navigate to="/orders" replace />;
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

export default function App() {
  return (
    <AuthProvider>
      <CustomerAuthProvider>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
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
            <Route path="/" element={<Navigate to="/dashboard" replace />} />
            <Route path="/dashboard" element={<DashboardPage />} />
            <Route path="/shipments-dashboard" element={<ShipmentsDashboardPage />} />
            <Route path="/anomalies" element={<AnomaliesPage />} />
            <Route path="/imports" element={<ImportsPage />} />
            <Route path="/orders" element={<OrdersPage />} />
            <Route path="/ship-queue" element={<ShipQueuePage />} />
            <Route path="/shipping-batches" element={<ShippingBatchesPage />} />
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
      </CustomerAuthProvider>
    </AuthProvider>
  );
}
