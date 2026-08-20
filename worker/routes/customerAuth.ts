import { Hono } from "hono";
import { setCookie, deleteCookie, getCookie } from "hono/cookie";
import { getDb } from "../db/client";
import { hashPassword, verifyPassword, isPasswordStrongEnough } from "../lib/passwords";
import { createCustomerSession, destroyCustomerSession, getSessionCustomer } from "../lib/customerSessions";
import { CUSTOMER_SESSION_COOKIE, type CustomerAppEnv } from "../middleware/customerAuth";

const MAX_FAILED_ATTEMPTS = 10;
const ATTEMPT_WINDOW_MINUTES = 15;

export const customerAuthRoutes = new Hono<CustomerAppEnv>();

function publicCustomer(customer: { id: string; name: string | null; email: string }) {
  return { id: customer.id, name: customer.name, email: customer.email };
}

// No email-sending integration exists in this project yet, so there's no
// verification link/OTP step here — matches the explicit user decision to
// keep order-linking Contract-Number-only for now (see
// customer_order_links.verification_method).
customerAuthRoutes.post("/register", async (c) => {
  const db = getDb(c.env.DB);
  const body = await c.req.json().catch(() => null);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  const contractNumber = typeof body?.contract_number === "string" ? body.contract_number.trim() : "";

  if (!email || !isPasswordStrongEnough(password)) {
    return c.json({ error: "INVALID_INPUT", message: "email and a password of at least 12 characters are required." }, 400);
  }

  const existing = await db.selectFrom("customers").select("id").where("email", "=", email).executeTakeFirst();
  if (existing) {
    return c.json({ error: "EMAIL_TAKEN", message: "An account with this email already exists." }, 409);
  }

  const id = crypto.randomUUID();
  const passwordHash = await hashPassword(password);
  await db
    .insertInto("customers")
    .values({ id, email, password_hash: passwordHash, name: name || null, active: 1 })
    .execute();

  let linkedOrderId: string | null = null;
  if (contractNumber) {
    const order = await db.selectFrom("orders").select("id").where("contract_number", "=", contractNumber).executeTakeFirst();
    if (order) {
      await db
        .insertInto("customer_order_links")
        .values({ customer_id: id, order_id: order.id, verification_method: "NONE" })
        .execute();
      linkedOrderId = order.id;
    }
  }

  const { token, expiresAt } = await createCustomerSession(db, id, { ip: c.req.header("cf-connecting-ip"), userAgent: c.req.header("user-agent") });
  setCookie(c, CUSTOMER_SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    expires: new Date(expiresAt),
  });

  return c.json({ id, email, name: name || null, linkedOrderId }, 201);
});

customerAuthRoutes.post("/login", async (c) => {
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
    .selectFrom("customer_login_attempts")
    .select(({ fn }) => [fn.countAll<number>().as("count")])
    .where("email", "=", email)
    .where("success", "=", 0)
    .where("attempted_at", ">=", windowStart)
    .executeTakeFirst();

  if ((recentFailures?.count ?? 0) >= MAX_FAILED_ATTEMPTS) {
    return c.json({ error: "TOO_MANY_ATTEMPTS", message: "Too many failed attempts. Try again in a few minutes." }, 429);
  }

  const customer = await db.selectFrom("customers").selectAll().where("email", "=", email).executeTakeFirst();
  const passwordOk = customer ? await verifyPassword(password, customer.password_hash) : false;
  const success = Boolean(customer && customer.active && passwordOk);

  await db
    .insertInto("customer_login_attempts")
    .values({ id: crypto.randomUUID(), email, success: success ? 1 : 0, ip_address: ip ?? null })
    .execute();

  if (!success || !customer) {
    return c.json({ error: "INVALID_CREDENTIALS", message: "Invalid email or password." }, 401);
  }

  const { token, expiresAt } = await createCustomerSession(db, customer.id, { ip, userAgent: c.req.header("user-agent") });
  await db.updateTable("customers").set({ last_login_at: new Date().toISOString() }).where("id", "=", customer.id).execute();

  setCookie(c, CUSTOMER_SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    expires: new Date(expiresAt),
  });

  return c.json(publicCustomer(customer));
});

customerAuthRoutes.post("/logout", async (c) => {
  const token = getCookie(c, CUSTOMER_SESSION_COOKIE);
  const db = getDb(c.env.DB);
  if (token) await destroyCustomerSession(db, token);
  deleteCookie(c, CUSTOMER_SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

customerAuthRoutes.get("/me", async (c) => {
  const token = getCookie(c, CUSTOMER_SESSION_COOKIE);
  if (!token) return c.json({ error: "UNAUTHENTICATED" }, 401);
  const db = getDb(c.env.DB);
  const customer = await getSessionCustomer(db, token);
  if (!customer) return c.json({ error: "UNAUTHENTICATED" }, 401);
  return c.json(publicCustomer(customer));
});
