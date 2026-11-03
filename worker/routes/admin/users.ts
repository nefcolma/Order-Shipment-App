import { Hono } from "hono";
import { getDb } from "../../db/client";
import { hashPassword, isPasswordStrongEnough } from "../../lib/passwords";
import { recordAudit } from "../../lib/audit";
import { requireAuth, requireRole, type AppEnv } from "../../middleware/auth";

export const usersRoutes = new Hono<AppEnv>();

usersRoutes.use("*", requireAuth, requireRole("ADMIN"));

usersRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  const users = await db
    .selectFrom("users")
    .select(["id", "name", "email", "role", "access_profile", "active", "last_login_at", "created_at"])
    .orderBy("name")
    .execute();
  return c.json(users);
});

usersRoutes.post("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const role = body?.role === "ADMIN" || body?.role === "OPERATIONS" ? body.role : null;
  const password = typeof body?.password === "string" ? body.password : "";
  // "BILLING" = the restricted profile (Billing section + Shipped list only,
  // migration 0022). It is always an OPERATIONS-role user; ADMIN can't carry it.
  const accessProfile = body?.access_profile === "BILLING" ? ("BILLING" as const) : null;

  if (!name || !email || !role || !isPasswordStrongEnough(password)) {
    return c.json(
      {
        error: "INVALID_INPUT",
        message: "name, email, role (OPERATIONS|ADMIN), and a password of at least 12 characters are required.",
      },
      400,
    );
  }

  if (accessProfile && role !== "OPERATIONS") {
    return c.json({ error: "INVALID_INPUT", message: "The Billing profile can't be combined with the Admin role." }, 400);
  }

  const db = getDb(c.env.DB);
  const admin = c.get("user");

  const existing = await db.selectFrom("users").select("id").where("email", "=", email).executeTakeFirst();
  if (existing) return c.json({ error: "EMAIL_TAKEN" }, 409);

  const id = crypto.randomUUID();
  const passwordHash = await hashPassword(password);
  await db
    .insertInto("users")
    .values({ id, name, email, password_hash: passwordHash, role, access_profile: accessProfile, active: 1 })
    .execute();

  await recordAudit(db, {
    userId: admin.id,
    action: "USER_CREATED",
    entityType: "USER",
    entityId: id,
    newValues: { name, email, role, access_profile: accessProfile },
    correlationId: c.get("correlationId"),
  });

  return c.json({ id, name, email, role, access_profile: accessProfile }, 201);
});

usersRoutes.patch("/:userId", async (c) => {
  const userId = c.req.param("userId");
  const db = getDb(c.env.DB);
  const existing = await db.selectFrom("users").selectAll().where("id", "=", userId).executeTakeFirst();
  if (!existing) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const admin = c.get("user");
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };

  if (body?.active !== undefined) patch.active = body.active ? 1 : 0;
  if (body?.role === "ADMIN" || body?.role === "OPERATIONS") patch.role = body.role;
  if (body?.access_profile === "BILLING" || body?.access_profile === null) patch.access_profile = body.access_profile;
  // Promoting someone to Admin lifts the restriction — an Admin can't stay "Billing only".
  if (patch.role === "ADMIN") patch.access_profile = null;
  if (patch.access_profile === "BILLING" && (patch.role ?? existing.role) !== "OPERATIONS") {
    return c.json({ error: "INVALID_INPUT", message: "The Billing profile can't be combined with the Admin role." }, 400);
  }
  if (typeof body?.name === "string" && body.name.trim()) patch.name = body.name.trim();
  if (typeof body?.password === "string" && isPasswordStrongEnough(body.password)) {
    patch.password_hash = await hashPassword(body.password);
  }

  await db.updateTable("users").set(patch).where("id", "=", userId).execute();
  const updated = await db
    .selectFrom("users")
    .select(["id", "name", "email", "role", "access_profile", "active"])
    .where("id", "=", userId)
    .executeTakeFirstOrThrow();

  await recordAudit(db, {
    userId: admin.id,
    action: "USER_UPDATED",
    entityType: "USER",
    entityId: userId,
    previousValues: { name: existing.name, role: existing.role, access_profile: existing.access_profile, active: existing.active },
    newValues: updated,
    correlationId: c.get("correlationId"),
  });

  return c.json(updated);
});
