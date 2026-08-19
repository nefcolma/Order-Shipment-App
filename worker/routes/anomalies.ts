import { Hono, type Context } from "hono";
import { getDb } from "../db/client";
import { recordAudit } from "../lib/audit";
import { requireAuth, type AppEnv } from "../middleware/auth";

export const anomaliesRoutes = new Hono<AppEnv>();
anomaliesRoutes.use("*", requireAuth);

anomaliesRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  const status = c.req.query("status") ?? "OPEN";
  const anomalies = await db
    .selectFrom("anomalies")
    .selectAll()
    .where("status", "=", status as never)
    .orderBy("severity", "desc")
    .orderBy("last_detected_at", "desc")
    .limit(100)
    .execute();
  return c.json(anomalies);
});

async function resolveOrDismiss(c: Context<AppEnv>, action: "RESOLVED" | "DISMISSED") {
  const db = getDb(c.env.DB);
  const anomalyId = c.req.param("anomalyId");
  if (!anomalyId) return c.json({ error: "INVALID_INPUT" }, 400);

  const anomaly = await db.selectFrom("anomalies").selectAll().where("id", "=", anomalyId).executeTakeFirst();
  if (!anomaly) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const notes = typeof body?.notes === "string" ? body.notes.trim() : "";
  const user = c.get("user");
  const nowIso = new Date().toISOString();

  await db
    .updateTable("anomalies")
    .set({ status: action, resolved_at: nowIso, resolved_by: user.id, resolution_notes: notes || null })
    .where("id", "=", anomalyId)
    .execute();

  await recordAudit(db, {
    userId: user.id,
    action: `ANOMALY_${action}`,
    entityType: "ANOMALY",
    entityId: anomalyId,
    reason: notes || null,
    correlationId: c.get("correlationId"),
  });

  const updated = await db.selectFrom("anomalies").selectAll().where("id", "=", anomalyId).executeTakeFirstOrThrow();
  return c.json(updated);
}

anomaliesRoutes.post("/:anomalyId/resolve", (c) => resolveOrDismiss(c, "RESOLVED"));
anomaliesRoutes.post("/:anomalyId/dismiss", (c) => resolveOrDismiss(c, "DISMISSED"));
