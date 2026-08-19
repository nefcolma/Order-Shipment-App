import { Hono } from "hono";
import type { AppEnv } from "./middleware/auth";
import { authRoutes } from "./routes/auth";
import { holdRulesRoutes } from "./routes/admin/holdRules";
import { usersRoutes } from "./routes/admin/users";
import { auditLogRoutes } from "./routes/auditLog";
import { importsRoutes } from "./routes/imports";
import { ordersRoutes } from "./routes/orders";
import { shipQueueRoutes } from "./routes/shipQueue";
import { shippingBatchesRoutes } from "./routes/shippingBatches";
import { shipmentsRoutes } from "./routes/shipments";
import { webhooksEasypostRoutes } from "./routes/webhooksEasypost";
import { getDb } from "./db/client";
import { runHoldReleaseJob } from "./jobs/holdRelease";
import { runEasyPostReconciliationJob } from "./jobs/easypostReconciliation";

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
app.route("/api/v1/orders", ordersRoutes);
app.route("/api/v1/ship-queue", shipQueueRoutes);
app.route("/api/v1/shipping-batches", shippingBatchesRoutes);
app.route("/api/v1/shipments", shipmentsRoutes);
app.route("/api/v1/webhooks/easypost", webhooksEasypostRoutes);

app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "INTERNAL_ERROR", message: "Something went wrong." }, 500);
});

app.notFound((c) => c.json({ error: "NOT_FOUND" }, 404));

export default {
  fetch: app.fetch,
  async scheduled(_event, env, ctx) {
    const db = getDb(env.DB);
    const jobs = [runHoldReleaseJob(db), runEasyPostReconciliationJob(db, env.EASYPOST_API_KEY)];
    ctx.waitUntil(
      Promise.allSettled(jobs).then((results) => {
        for (const result of results) {
          if (result.status === "rejected") console.error("scheduled job failed", result.reason);
        }
      }),
    );
  },
} satisfies ExportedHandler<AppEnv["Bindings"]>;
