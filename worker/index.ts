import { Hono } from "hono";
import type { AppEnv } from "./middleware/auth";
import { authRoutes } from "./routes/auth";
import { holdRulesRoutes } from "./routes/admin/holdRules";
import { usersRoutes } from "./routes/admin/users";
import { auditLogRoutes } from "./routes/auditLog";
import { importsRoutes } from "./routes/imports";
import { masterlistImportRoutes } from "./routes/masterlistImport";
import { ordersRoutes } from "./routes/orders";
import { shippingBatchesRoutes } from "./routes/shippingBatches";
import { shipmentsRoutes } from "./routes/shipments";
import { webhooksEasypostRoutes } from "./routes/webhooksEasypost";
import { anomaliesRoutes } from "./routes/anomalies";
import { dashboardRoutes } from "./routes/dashboard";
import { shipmentsDashboardRoutes } from "./routes/shipmentsDashboard";
import { smartChargesRoutes } from "./routes/smartCharges";
import { inventoryRoutes } from "./routes/inventory";
import { invoicesRoutes } from "./routes/invoices";
import { billingRoutes } from "./routes/billing";
import { smartMonthlyRoutes } from "./routes/smartMonthly";
import { trackRoutes } from "./routes/track";
import { smartAccessRoutes } from "./routes/smartAccess";
import { getDb } from "./db/client";
import { runHoldReleaseJob } from "./jobs/holdRelease";
import { runEasyPostReconciliationJob } from "./jobs/easypostReconciliation";
import { runEasyPostLabelSearchJob } from "./jobs/easypostLabelSearch";
import { runOdooInvoiceSyncJob } from "./jobs/odooInvoiceSync";
import { runAnomalyScanJob } from "./jobs/anomalyScan";

const app = new Hono<AppEnv>();

app.use("*", async (c, next) => {
  c.set("correlationId", crypto.randomUUID());
  await next();
});

app.get("/api/health", (c) => c.json({ ok: true, time: new Date().toISOString() }));

app.route("/api/v1/auth", authRoutes);
app.route("/api/v1/admin/hold-rules", holdRulesRoutes);
app.route("/api/v1/admin/users", usersRoutes);
app.route("/api/v1/audit-log", auditLogRoutes);
app.route("/api/v1/imports", importsRoutes);
// Its own dedicated prefix, not nested under /api/v1/imports — mounting an
// auth-gated sub-router under a path another router already owns is the
// exact Hono pitfall documented in CLAUDE.md's Milestone 5 notes (a
// webhook route once inherited a sibling's requireAuth this same way).
app.route("/api/v1/masterlist-import", masterlistImportRoutes);
app.route("/api/v1/orders", ordersRoutes);
app.route("/api/v1/shipping-batches", shippingBatchesRoutes);
app.route("/api/v1/shipments", shipmentsRoutes);
app.route("/api/v1/webhooks/easypost", webhooksEasypostRoutes);
app.route("/api/v1/anomalies", anomaliesRoutes);
app.route("/api/v1/dashboard", dashboardRoutes);
app.route("/api/v1/shipments-dashboard", shipmentsDashboardRoutes);
app.route("/api/v1/smart-charges", smartChargesRoutes);
app.route("/api/v1/inventory", inventoryRoutes);
app.route("/api/v1/invoices", invoicesRoutes);
app.route("/api/v1/billing", billingRoutes);
app.route("/api/v1/smart-monthly", smartMonthlyRoutes);

// Customer-facing tracking: a fully public, anonymous lookup by Order
// Number — no accounts (the old login/registration system was decommissioned,
// see CLAUDE.md). Mounted at its own dedicated prefix (never under a shared
// auth-gated root — see the Hono sub-app routing bug documented in
// CLAUDE.md's Milestone 5 notes).
app.route("/api/v1/track", trackRoutes);
app.route("/api/v1/smart-access", smartAccessRoutes);

app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "INTERNAL_ERROR", message: "Something went wrong." }, 500);
});

app.notFound((c) => c.json({ error: "NOT_FOUND" }, 404));

export default {
  fetch: app.fetch,
  async scheduled(_event, env, ctx) {
    const db = getDb(env.DB);
    // Anomaly scan runs last so it sees the results of the other two jobs
    // from this same tick (spec: scan should run "after imports, shipment
    // events... and scheduled runs").
    ctx.waitUntil(
      Promise.allSettled([runHoldReleaseJob(db), runEasyPostReconciliationJob(db, env.EASYPOST_API_KEY)])
        .then((results) => {
          for (const result of results) {
            if (result.status === "rejected") console.error("scheduled job failed", result.reason);
          }
          return runAnomalyScanJob(db);
        })
        .catch((err) => console.error("anomaly scan failed", err)),
    );
    // Independent of the jobs above (it can run for a couple of minutes): a
    // failure or slow tick here must never hold up the midnight release.
    ctx.waitUntil(runEasyPostLabelSearchJob(db, env.EASYPOST_API_KEY).catch((err) => console.error("label search failed", err)));
    // Every other day, read-only against Odoo: links orders to their invoices and
    // sets Invoice = Yes (see worker/jobs/odooInvoiceSync.ts).
    ctx.waitUntil(runOdooInvoiceSyncJob(db, env.DB, env).catch((err) => console.error("odoo invoice sync failed", err)));
  },
} satisfies ExportedHandler<AppEnv["Bindings"]>;
