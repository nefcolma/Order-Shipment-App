import { Hono } from "hono";
import { getDb } from "../db/client";
import { buildCustomerOrderView } from "../lib/customerOrderView";
import type { AppEnv } from "../middleware/auth";

const MAX_FAILED_ATTEMPTS = 10;
const ATTEMPT_WINDOW_MINUTES = 15;

export const trackRoutes = new Hono<AppEnv>();

// Public, unauthenticated lookup by Contract Number ("Order Number" on the
// bulk shipping report — same field). Deliberately minimal: no full street
// address, no cancel action — those require logging in (see
// worker/routes/customerOrders.ts). Rate-limited the same way staff login
// is, to close off casual enumeration of Contract Numbers.
trackRoutes.get("/:contractNumber", async (c) => {
  const contractNumber = c.req.param("contractNumber")?.trim();
  if (!contractNumber) return c.json({ error: "INVALID_INPUT" }, 400);

  const db = getDb(c.env.DB);
  const ip = c.req.header("cf-connecting-ip") ?? undefined;

  const windowStart = new Date(Date.now() - ATTEMPT_WINDOW_MINUTES * 60_000).toISOString();
  const recentFailures = await db
    .selectFrom("track_lookup_attempts")
    .select(({ fn }) => [fn.countAll<number>().as("count")])
    .where("ip_address", "=", ip ?? "")
    .where("success", "=", 0)
    .where("attempted_at", ">=", windowStart)
    .executeTakeFirst();

  if (ip && (recentFailures?.count ?? 0) >= MAX_FAILED_ATTEMPTS) {
    return c.json({ error: "TOO_MANY_ATTEMPTS", message: "Too many attempts. Try again in a few minutes." }, 429);
  }

  const order = await db
    .selectFrom("orders")
    .selectAll()
    .where("contract_number", "=", contractNumber)
    .where("deleted_at", "is", null)
    .executeTakeFirst();

  await db
    .insertInto("track_lookup_attempts")
    .values({ id: crypto.randomUUID(), contract_number: contractNumber, success: order ? 1 : 0, ip_address: ip ?? null })
    .execute();

  if (!order) return c.json({ error: "NOT_FOUND", message: "No order found with that Order Number." }, 404);

  const shipments = await db.selectFrom("shipments").selectAll().where("order_id", "=", order.id).execute();
  const view = buildCustomerOrderView(order, shipments);

  return c.json({
    contractNumber: order.contract_number,
    state: order.state,
    city: order.city,
    ...view,
  });
});
