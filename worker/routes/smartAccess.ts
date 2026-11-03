import { Hono } from "hono";
import { setCookie, deleteCookie, getCookie } from "hono/cookie";
import { getDb } from "../db/client";
import { recordAudit } from "../lib/audit";
import { timingSafeEqualStr } from "../lib/easypostWebhook";
import { createSmartAccessSession, destroySmartAccessSession, isValidSmartAccessSession } from "../lib/smartAccessSessions";
import { getCachedDashboardPayload, computeUrnsShippedInRange, DATE_KEY_RE } from "./dashboard";
import { buildForShippingForRequest, buildShippedForRequest, buildTrackingPayload, buildRemovedCancelledPage, buildLocatePayload, parseDashboardFilters } from "./shipmentsDashboard";
import { parseForShippingPaging } from "../lib/forShippingPaging";
import { parseRemovedCancelledPaging, parseShippedPaging } from "../lib/listPaging";
import { SMART_ACCESS_SESSION_COOKIE, requireSmartAccess, type SmartAccessAppEnv } from "../middleware/smartAccess";

const MAX_FAILED_ATTEMPTS = 10;
const ATTEMPT_WINDOW_MINUTES = 15;

/**
 * "Smart Access" — a read-only entry point into the exact same Home +
 * Shipments Dashboard data staff see, gated by one shared password instead
 * of individual accounts. Deliberately separate from staff auth
 * (worker/routes/auth.ts) — confirmed with the user this is for a
 * small, known external group (business partners, other funeral homes),
 * not the general public or real customers of the funeral service (who use
 * the fully separate, anonymous Order Number lookup at worker/routes/
 * track.ts — the individual-account customer portal that used to sit
 * alongside it was decommissioned, see CLAUDE.md).
 * No mutation routes are exposed here at all — every endpoint below is a
 * GET reusing the same build*Payload functions the real staff routes call,
 * so this can never drift out of sync with what staff actually see.
 */
export const smartAccessRoutes = new Hono<SmartAccessAppEnv>();

smartAccessRoutes.post("/login", async (c) => {
  if (!c.env.SMART_ACCESS_PASSWORD) {
    return c.json({ error: "SMART_ACCESS_NOT_CONFIGURED" }, 503);
  }

  const db = getDb(c.env.DB);
  const ip = c.req.header("cf-connecting-ip") ?? undefined;

  // Scoped by IP, not global — this is a single shared password for
  // everyone in the group, so a global counter would let one person's
  // mistyped attempts lock the whole group out. (Caught during local
  // testing: 10 failed curl attempts from this one machine tripped the
  // limit for the very next real login too, before this fix.)
  const windowStart = new Date(Date.now() - ATTEMPT_WINDOW_MINUTES * 60_000).toISOString();
  const recentFailures = await db
    .selectFrom("smart_access_login_attempts")
    .select(({ fn }) => [fn.countAll<number>().as("count")])
    .where("success", "=", 0)
    .where("attempted_at", ">=", windowStart)
    .where("ip_address", "is", ip ?? null)
    .executeTakeFirst();
  if ((recentFailures?.count ?? 0) >= MAX_FAILED_ATTEMPTS) {
    return c.json({ error: "TOO_MANY_ATTEMPTS", message: "Too many failed attempts. Try again in a few minutes." }, 429);
  }

  const body = await c.req.json().catch(() => null);
  const password = typeof body?.password === "string" ? body.password : "";
  const success = password.length > 0 && timingSafeEqualStr(password, c.env.SMART_ACCESS_PASSWORD);

  await db
    .insertInto("smart_access_login_attempts")
    .values({ id: crypto.randomUUID(), success: success ? 1 : 0, ip_address: ip ?? null })
    .execute();

  // No individual identity to name (userId: null, matching how webhook-
  // triggered audit entries already do this elsewhere) — this is still
  // worth recording in the same audit log staff already check, since it's
  // the only visibility anyone gets into "did someone use the shared
  // password" for a realm with no per-person accounts.
  await recordAudit(db, {
    userId: null,
    action: success ? "SMART_ACCESS_LOGIN_SUCCESS" : "SMART_ACCESS_LOGIN_FAILURE",
    entityType: "SMART_ACCESS",
    entityId: null,
    reason: ip ? `IP: ${ip}` : undefined,
    correlationId: c.get("correlationId"),
  });

  if (!success) {
    return c.json({ error: "INVALID_PASSWORD", message: "Incorrect password." }, 401);
  }

  const { token, expiresAt } = await createSmartAccessSession(db, { ip, userAgent: c.req.header("user-agent") });
  setCookie(c, SMART_ACCESS_SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    expires: new Date(expiresAt),
  });

  return c.json({ ok: true });
});

smartAccessRoutes.post("/logout", async (c) => {
  const token = getCookie(c, SMART_ACCESS_SESSION_COOKIE);
  if (token) await destroySmartAccessSession(getDb(c.env.DB), token);
  deleteCookie(c, SMART_ACCESS_SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

// Lets the frontend check "am I already in" on load, without needing a
// dedicated identity to return (there is none) — mirrors /api/v1/auth/me's
// role in the staff app.
smartAccessRoutes.get("/me", async (c) => {
  const token = getCookie(c, SMART_ACCESS_SESSION_COOKIE);
  const valid = token ? await isValidSmartAccessSession(getDb(c.env.DB), token) : false;
  if (!valid) return c.json({ error: "UNAUTHENTICATED" }, 401);
  return c.json({ ok: true });
});

smartAccessRoutes.use("/data/*", requireSmartAccess);
smartAccessRoutes.get("/data/dashboard", async (c) => c.json(await getCachedDashboardPayload(getDb(c.env.DB))));
// The For Shipping list loads in pages as the person scrolls (see worker/lib/forShippingPaging.ts) — same
// parameters and answer as the staff route, minus the name-conflict data this read-only realm never gets.
smartAccessRoutes.get("/data/shipments-dashboard/for-shipping", async (c) => {
  const paging = parseForShippingPaging(c.req.query());
  if ("error" in paging) return c.json({ error: "INVALID_INPUT", message: paging.error }, 400);
  return c.json(await buildForShippingForRequest(getDb(c.env.DB), parseDashboardFilters(c), paging));
});
// Shipped and Removed/Cancelled page the same way (worker/lib/listPaging.ts, 2026-10-30).
smartAccessRoutes.get("/data/shipments-dashboard/shipped", async (c) => {
  const paging = parseShippedPaging(c.req.query());
  if ("error" in paging) return c.json({ error: "INVALID_INPUT", message: paging.error }, 400);
  return c.json(await buildShippedForRequest(getDb(c.env.DB), parseDashboardFilters(c), paging));
});
smartAccessRoutes.get("/data/shipments-dashboard/tracking", async (c) => c.json(await buildTrackingPayload(getDb(c.env.DB))));
smartAccessRoutes.get("/data/shipments-dashboard/removed-cancelled", async (c) => {
  const paging = parseRemovedCancelledPaging(c.req.query());
  if ("error" in paging) return c.json({ error: "INVALID_INPUT", message: paging.error }, 400);
  return c.json(await buildRemovedCancelledPage(getDb(c.env.DB), parseDashboardFilters(c), paging));
});
smartAccessRoutes.get("/data/shipments-dashboard/locate", async (c) => {
  const q = (c.req.query("q") ?? "").trim();
  if (!q) return c.json({ forShipping: false, shipped: false, removedCancelled: false });
  return c.json(await buildLocatePayload(getDb(c.env.DB), q));
});
smartAccessRoutes.get("/data/dashboard/urns-shipped", async (c) => {
  const start = c.req.query("start");
  const end = c.req.query("end");
  if (!start || !end || !DATE_KEY_RE.test(start) || !DATE_KEY_RE.test(end)) {
    return c.json({ error: "INVALID_INPUT", message: "start and end query params (YYYY-MM-DD) are required." }, 400);
  }
  if (start > end) {
    return c.json({ error: "INVALID_INPUT", message: "start must not be after end." }, 400);
  }
  return c.json(await computeUrnsShippedInRange(getDb(c.env.DB), start, end));
});
