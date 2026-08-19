import type { Context, Next } from "hono";
import { getCookie, deleteCookie } from "hono/cookie";
import { getDb } from "../db/client";
import { getSessionUser } from "../lib/sessions";
import type { Env } from "../env";
import type { User } from "../db/types";

export const SESSION_COOKIE = "osa_session";

export type AppEnv = { Bindings: Env; Variables: { user: User; correlationId: string } };

export async function requireAuth(c: Context<AppEnv>, next: Next) {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return c.json({ error: "UNAUTHENTICATED" }, 401);

  const db = getDb(c.env.DB);
  const user = await getSessionUser(db, token);
  if (!user) {
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ error: "UNAUTHENTICATED" }, 401);
  }

  c.set("user", user);
  await next();
}

export function requireRole(role: "ADMIN" | "OPERATIONS") {
  return async (c: Context<AppEnv>, next: Next) => {
    const user = c.get("user");
    // ADMIN implicitly has every OPERATIONS permission (spec §4).
    if (!user || (user.role !== role && !(role === "OPERATIONS" && user.role === "ADMIN"))) {
      return c.json({ error: "FORBIDDEN" }, 403);
    }
    await next();
  };
}
