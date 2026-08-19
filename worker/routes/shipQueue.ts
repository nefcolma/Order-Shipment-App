import { Hono } from "hono";
import { getDb } from "../db/client";
import { requireAuth, type AppEnv } from "../middleware/auth";

export const shipQueueRoutes = new Hono<AppEnv>();
shipQueueRoutes.use("*", requireAuth);

shipQueueRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  const orders = await db
    .selectFrom("orders")
    .selectAll()
    .where("order_status", "=", "READY_TO_SHIP")
    .where("active_shipping_batch_id", "is", null)
    .orderBy("eligible_ship_at", "asc")
    .execute();
  return c.json(orders);
});
