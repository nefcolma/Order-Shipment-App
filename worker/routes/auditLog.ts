import { Hono } from "hono";
import { getDb } from "../db/client";
import { requireAuth, requireRole, type AppEnv } from "../middleware/auth";

export const auditLogRoutes = new Hono<AppEnv>();

auditLogRoutes.use("*", requireAuth, requireRole("ADMIN"));

auditLogRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  const limit = Math.min(Number(c.req.query("limit")) || 100, 500);
  const entityType = c.req.query("entity_type");
  const entityId = c.req.query("entity_id");

  let query = db.selectFrom("audit_log").selectAll().orderBy("timestamp", "desc").limit(limit);
  if (entityType) query = query.where("entity_type", "=", entityType);
  if (entityId) query = query.where("entity_id", "=", entityId);

  const rows = await query.execute();
  return c.json(rows);
});
