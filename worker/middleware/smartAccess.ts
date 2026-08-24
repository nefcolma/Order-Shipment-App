import type { Context, Next } from "hono";
import { getCookie, deleteCookie } from "hono/cookie";
import { getDb } from "../db/client";
import { isValidSmartAccessSession } from "../lib/smartAccessSessions";
import type { Env } from "../env";

export const SMART_ACCESS_SESSION_COOKIE = "osa_smart_access_session";

export type SmartAccessAppEnv = { Bindings: Env; Variables: { correlationId: string } };

// No per-person identity to attach to context (one shared password, not
// individual accounts) — this middleware only proves "the correct password
// was entered and the resulting session hasn't expired," gating read-only
// routes exactly like requireAuth/requireCustomerAuth gate their own realms.
export async function requireSmartAccess(c: Context<SmartAccessAppEnv>, next: Next) {
  const token = getCookie(c, SMART_ACCESS_SESSION_COOKIE);
  if (!token) return c.json({ error: "UNAUTHENTICATED" }, 401);

  const db = getDb(c.env.DB);
  const valid = await isValidSmartAccessSession(db, token);
  if (!valid) {
    deleteCookie(c, SMART_ACCESS_SESSION_COOKIE, { path: "/" });
    return c.json({ error: "UNAUTHENTICATED" }, 401);
  }

  await next();
}
