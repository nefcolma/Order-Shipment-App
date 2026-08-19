import { Hono } from "hono";
import { getDb } from "../../db/client";
import { recordAudit } from "../../lib/audit";
import { requireAuth, requireRole, type AppEnv } from "../../middleware/auth";

export const holdRulesRoutes = new Hono<AppEnv>();

holdRulesRoutes.use("*", requireAuth, requireRole("ADMIN"));

holdRulesRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  const rules = await db.selectFrom("hold_rules").selectAll().orderBy("state").execute();
  return c.json(rules);
});

holdRulesRoutes.post("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  const state = typeof body?.state === "string" ? body.state.trim().toUpperCase() : "";
  const nominalDays = Number(body?.nominal_business_days);
  const allowedVariance = body?.allowed_variance_days !== undefined ? Number(body.allowed_variance_days) : 1;
  const effectiveFrom = typeof body?.effective_from === "string" ? body.effective_from : new Date().toISOString();

  if (!/^[A-Z]{2}$/.test(state) || !Number.isFinite(nominalDays) || nominalDays < 0) {
    return c.json(
      { error: "INVALID_INPUT", message: "state (2-letter code) and nominal_business_days (>= 0) are required." },
      400,
    );
  }

  const db = getDb(c.env.DB);
  const user = c.get("user");
  const id = crypto.randomUUID();
  const rule = {
    id,
    state,
    nominal_business_days: nominalDays,
    allowed_variance_days: allowedVariance,
    effective_from: effectiveFrom,
    effective_to: null,
    active: 1 as const,
    created_by: user.id,
    updated_by: user.id,
  };

  await db.insertInto("hold_rules").values(rule).execute();
  await recordAudit(db, {
    userId: user.id,
    action: "HOLD_RULE_CREATED",
    entityType: "HOLD_RULE",
    entityId: id,
    newValues: rule,
    correlationId: c.get("correlationId"),
  });

  return c.json(rule, 201);
});

holdRulesRoutes.patch("/:ruleId", async (c) => {
  const ruleId = c.req.param("ruleId");
  const db = getDb(c.env.DB);
  const existing = await db.selectFrom("hold_rules").selectAll().where("id", "=", ruleId).executeTakeFirst();
  if (!existing) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const user = c.get("user");
  const patch: Record<string, unknown> = { updated_by: user.id, updated_at: new Date().toISOString() };

  if (body?.nominal_business_days !== undefined) {
    const days = Number(body.nominal_business_days);
    if (!Number.isFinite(days) || days < 0) {
      return c.json({ error: "INVALID_INPUT", message: "nominal_business_days must be >= 0." }, 400);
    }
    patch.nominal_business_days = days;
  }
  if (body?.allowed_variance_days !== undefined) patch.allowed_variance_days = Number(body.allowed_variance_days);
  if (body?.active !== undefined) patch.active = body.active ? 1 : 0;
  if (body?.effective_to !== undefined) patch.effective_to = body.effective_to;

  await db.updateTable("hold_rules").set(patch).where("id", "=", ruleId).execute();
  const updated = await db.selectFrom("hold_rules").selectAll().where("id", "=", ruleId).executeTakeFirstOrThrow();

  await recordAudit(db, {
    userId: user.id,
    action: "HOLD_RULE_UPDATED",
    entityType: "HOLD_RULE",
    entityId: ruleId,
    previousValues: existing,
    newValues: updated,
    correlationId: c.get("correlationId"),
  });

  return c.json(updated);
});
