import { Hono } from "hono";
import { setCookie, deleteCookie, getCookie } from "hono/cookie";
import { getDb } from "../db/client";
import { hashPassword, verifyPassword, isPasswordStrongEnough } from "../lib/passwords";
import { createSession, destroySession } from "../lib/sessions";
import { recordAudit } from "../lib/audit";
import { requireAuth, SESSION_COOKIE, type AppEnv } from "../middleware/auth";

const MAX_FAILED_ATTEMPTS = 10;
const ATTEMPT_WINDOW_MINUTES = 15;

export const authRoutes = new Hono<AppEnv>();

function publicUser(user: { id: string; name: string; email: string; role: string; access_profile?: string | null }) {
  // accessProfile is null for everyone except the restricted Billing profile
  // (migration 0022); the frontend uses it to trim the sidebar and routes —
  // the real enforcement is server-side in requireAuth.
  return { id: user.id, name: user.name, email: user.email, role: user.role, accessProfile: user.access_profile ?? null };
}

// Only usable when zero users exist — creates the first ADMIN account, then
// disables itself. There is no public registration otherwise (spec §4).
authRoutes.post("/bootstrap", async (c) => {
  const db = getDb(c.env.DB);

  const existing = await db
    .selectFrom("users")
    .select(({ fn }) => [fn.countAll<number>().as("count")])
    .executeTakeFirst();
  if ((existing?.count ?? 0) > 0) {
    return c.json({ error: "ALREADY_BOOTSTRAPPED", message: "An admin account already exists." }, 403);
  }

  const body = await c.req.json().catch(() => null);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body?.password === "string" ? body.password : "";

  if (!name || !email || !isPasswordStrongEnough(password)) {
    return c.json(
      { error: "INVALID_INPUT", message: "name, email, and a password of at least 12 characters are required." },
      400,
    );
  }

  const id = crypto.randomUUID();
  const passwordHash = await hashPassword(password);
  await db
    .insertInto("users")
    .values({ id, name, email, password_hash: passwordHash, role: "ADMIN", active: 1 })
    .execute();

  await recordAudit(db, {
    userId: id,
    action: "BOOTSTRAP_ADMIN_CREATED",
    entityType: "USER",
    entityId: id,
    newValues: { name, email, role: "ADMIN" },
    correlationId: c.get("correlationId"),
  });

  return c.json({ ok: true, id, email, role: "ADMIN" }, 201);
});

// Public, always-available self-service signup for staff — always
// OPERATIONS, never ADMIN. Confirmed with the user: the admin account
// stays a separate, deliberate thing (only an existing admin can create
// another admin, via the Users admin page); this is specifically for
// ordinary staff who just need to log in and work, replacing the old
// "set up the first admin" bootstrap link on the login page (which only
// ever worked once, before any user existed, and is a dead end now that
// a real admin already exists).
authRoutes.post("/register", async (c) => {
  const db = getDb(c.env.DB);
  const body = await c.req.json().catch(() => null);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body?.password === "string" ? body.password : "";

  if (!name || !email || !isPasswordStrongEnough(password)) {
    return c.json(
      { error: "INVALID_INPUT", message: "name, email, and a password of at least 12 characters are required." },
      400,
    );
  }

  const existingUser = await db.selectFrom("users").select("id").where("email", "=", email).executeTakeFirst();
  if (existingUser) {
    return c.json({ error: "EMAIL_TAKEN", message: "An account with this email already exists." }, 409);
  }

  const id = crypto.randomUUID();
  const passwordHash = await hashPassword(password);
  await db
    .insertInto("users")
    .values({ id, name, email, password_hash: passwordHash, role: "OPERATIONS", active: 1 })
    .execute();

  await recordAudit(db, {
    userId: id,
    action: "WORKER_SELF_REGISTERED",
    entityType: "USER",
    entityId: id,
    newValues: { name, email, role: "OPERATIONS" },
    correlationId: c.get("correlationId"),
  });

  return c.json({ ok: true, id, email, role: "OPERATIONS" }, 201);
});

authRoutes.post("/login", async (c) => {
  const body = await c.req.json().catch(() => null);
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  if (!email || !password) {
    return c.json({ error: "INVALID_INPUT", message: "Email and password are required." }, 400);
  }

  const db = getDb(c.env.DB);
  const ip = c.req.header("cf-connecting-ip") ?? undefined;

  const windowStart = new Date(Date.now() - ATTEMPT_WINDOW_MINUTES * 60_000).toISOString();
  const recentFailures = await db
    .selectFrom("login_attempts")
    .select(({ fn }) => [fn.countAll<number>().as("count")])
    .where("email", "=", email)
    .where("success", "=", 0)
    .where("attempted_at", ">=", windowStart)
    .executeTakeFirst();

  if ((recentFailures?.count ?? 0) >= MAX_FAILED_ATTEMPTS) {
    return c.json(
      { error: "TOO_MANY_ATTEMPTS", message: "Too many failed attempts. Try again in a few minutes." },
      429,
    );
  }

  const user = await db.selectFrom("users").selectAll().where("email", "=", email).executeTakeFirst();
  const passwordOk = user ? await verifyPassword(password, user.password_hash) : false;
  const success = Boolean(user && user.active && passwordOk);

  await db
    .insertInto("login_attempts")
    .values({ id: crypto.randomUUID(), email, success: success ? 1 : 0, ip_address: ip ?? null })
    .execute();

  await recordAudit(db, {
    userId: user?.id ?? null,
    action: success ? "LOGIN_SUCCESS" : "LOGIN_FAILURE",
    entityType: "USER",
    entityId: user?.id ?? null,
    correlationId: c.get("correlationId"),
  });

  if (!success || !user) {
    return c.json({ error: "INVALID_CREDENTIALS", message: "Invalid email or password." }, 401);
  }

  const { token, expiresAt } = await createSession(db, user.id, {
    ip,
    userAgent: c.req.header("user-agent"),
  });
  await db.updateTable("users").set({ last_login_at: new Date().toISOString() }).where("id", "=", user.id).execute();

  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    expires: new Date(expiresAt),
  });

  return c.json(publicUser(user));
});

authRoutes.post("/logout", requireAuth, async (c) => {
  const token = getCookie(c, SESSION_COOKIE);
  const db = getDb(c.env.DB);
  if (token) await destroySession(db, token);
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

authRoutes.get("/me", requireAuth, async (c) => {
  return c.json(publicUser(c.get("user")));
});

authRoutes.post("/change-password", requireAuth, async (c) => {
  const body = await c.req.json().catch(() => null);
  const currentPassword = typeof body?.current_password === "string" ? body.current_password : "";
  const newPassword = typeof body?.new_password === "string" ? body.new_password : "";

  if (!isPasswordStrongEnough(newPassword)) {
    return c.json({ error: "INVALID_INPUT", message: "New password must be at least 12 characters." }, 400);
  }

  const user = c.get("user");
  const db = getDb(c.env.DB);
  const fullUser = await db.selectFrom("users").selectAll().where("id", "=", user.id).executeTakeFirstOrThrow();

  const ok = await verifyPassword(currentPassword, fullUser.password_hash);
  if (!ok) {
    return c.json({ error: "INVALID_CREDENTIALS", message: "Current password is incorrect." }, 401);
  }

  const newHash = await hashPassword(newPassword);
  await db
    .updateTable("users")
    .set({ password_hash: newHash, updated_at: new Date().toISOString() })
    .where("id", "=", user.id)
    .execute();

  await recordAudit(db, {
    userId: user.id,
    action: "PASSWORD_CHANGED",
    entityType: "USER",
    entityId: user.id,
    correlationId: c.get("correlationId"),
  });

  return c.json({ ok: true });
});
