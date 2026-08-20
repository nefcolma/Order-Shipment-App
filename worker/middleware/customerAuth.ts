import type { Context, Next } from "hono";
import { getCookie, deleteCookie } from "hono/cookie";
import { getDb } from "../db/client";
import { getSessionCustomer } from "../lib/customerSessions";
import type { Env } from "../env";
import type { Customer } from "../db/types";

export const CUSTOMER_SESSION_COOKIE = "osa_customer_session";

export type CustomerAppEnv = { Bindings: Env; Variables: { customer: Customer; correlationId: string } };

export async function requireCustomerAuth(c: Context<CustomerAppEnv>, next: Next) {
  const token = getCookie(c, CUSTOMER_SESSION_COOKIE);
  if (!token) return c.json({ error: "UNAUTHENTICATED" }, 401);

  const db = getDb(c.env.DB);
  const customer = await getSessionCustomer(db, token);
  if (!customer) {
    deleteCookie(c, CUSTOMER_SESSION_COOKIE, { path: "/" });
    return c.json({ error: "UNAUTHENTICATED" }, 401);
  }

  c.set("customer", customer);
  await next();
}
