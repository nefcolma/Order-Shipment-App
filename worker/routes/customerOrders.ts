import { Hono } from "hono";
import { getDb } from "../db/client";
import { recordAudit } from "../lib/audit";
import { buildCustomerOrderView } from "../lib/customerOrderView";
import { requireCustomerAuth, type CustomerAppEnv } from "../middleware/customerAuth";

export const customerOrdersRoutes = new Hono<CustomerAppEnv>();
customerOrdersRoutes.use("*", requireCustomerAuth);

customerOrdersRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  const customer = c.get("customer");

  const orders = await db
    .selectFrom("customer_order_links")
    .innerJoin("orders", "orders.id", "customer_order_links.order_id")
    .selectAll("orders")
    .where("customer_order_links.customer_id", "=", customer.id)
    .orderBy("customer_order_links.linked_at", "desc")
    .execute();

  const results = [];
  for (const order of orders) {
    const shipments = await db.selectFrom("shipments").selectAll().where("order_id", "=", order.id).execute();
    results.push({
      id: order.id,
      contractNumber: order.contract_number,
      shippingRecipientName: order.shipping_recipient_name,
      city: order.city,
      state: order.state,
      ...buildCustomerOrderView(order, shipments),
    });
  }

  return c.json(results);
});

customerOrdersRoutes.post("/link", async (c) => {
  const db = getDb(c.env.DB);
  const customer = c.get("customer");
  const body = await c.req.json().catch(() => null);
  const contractNumber = typeof body?.contract_number === "string" ? body.contract_number.trim() : "";
  if (!contractNumber) return c.json({ error: "INVALID_INPUT", message: "contract_number is required." }, 400);

  const order = await db.selectFrom("orders").select("id").where("contract_number", "=", contractNumber).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND", message: "No order found with that Order Number." }, 404);

  await db
    .insertInto("customer_order_links")
    .values({ customer_id: customer.id, order_id: order.id, verification_method: "NONE" })
    .onConflict((oc) => oc.columns(["customer_id", "order_id"]).doNothing())
    .execute();

  return c.json({ linked: true, orderId: order.id });
});

customerOrdersRoutes.get("/:orderId", async (c) => {
  const db = getDb(c.env.DB);
  const customer = c.get("customer");
  const orderId = c.req.param("orderId");

  // Ownership check and existence check collapse into the same 404 — never
  // give a different response for "not yours" vs. "doesn't exist" (spec
  // §11-style privacy posture, same reasoning as the anonymous /track
  // endpoint not exposing full addresses).
  const link = await db
    .selectFrom("customer_order_links")
    .select("order_id")
    .where("customer_id", "=", customer.id)
    .where("order_id", "=", orderId)
    .executeTakeFirst();
  if (!link) return c.json({ error: "NOT_FOUND" }, 404);

  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const shipments = await db.selectFrom("shipments").selectAll().where("order_id", "=", orderId).execute();
  const view = buildCustomerOrderView(order, shipments);

  return c.json({
    id: order.id,
    contractNumber: order.contract_number,
    shippingRecipientName: order.shipping_recipient_name,
    primaryStreetAddress: order.primary_street_address,
    secondaryAddress: order.secondary_address,
    city: order.city,
    state: order.state,
    zip: order.zip,
    saleDate: order.sale_date,
    ...view,
  });
});

customerOrdersRoutes.post("/:orderId/cancel", async (c) => {
  const db = getDb(c.env.DB);
  const customer = c.get("customer");
  const orderId = c.req.param("orderId");

  const link = await db
    .selectFrom("customer_order_links")
    .select("order_id")
    .where("customer_id", "=", customer.id)
    .where("order_id", "=", orderId)
    .executeTakeFirst();
  if (!link) return c.json({ error: "NOT_FOUND" }, 404);

  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const shipments = await db.selectFrom("shipments").selectAll().where("order_id", "=", orderId).execute();
  const view = buildCustomerOrderView(order, shipments);
  if (!view.canCancel) {
    return c.json({ error: "CANNOT_CANCEL", message: "This order can no longer be canceled." }, 409);
  }

  const nowIso = new Date().toISOString();
  const wasBatched = order.order_status === "BATCHED" && order.active_shipping_batch_id;

  await db
    .updateTable("orders")
    .set({ order_status: "CANCELED", active_shipping_batch_id: null, updated_at: nowIso })
    .where("id", "=", orderId)
    .execute();

  if (wasBatched) {
    const shippingBatchId = order.active_shipping_batch_id as string;
    await db.deleteFrom("shipping_batch_orders").where("order_id", "=", orderId).execute();
    const { count } = await db
      .selectFrom("shipping_batch_orders")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .where("shipping_batch_id", "=", shippingBatchId)
      .executeTakeFirstOrThrow();
    await db.updateTable("shipping_batches").set({ order_count: count }).where("id", "=", shippingBatchId).execute();
  }

  await recordAudit(db, {
    userId: null,
    action: "CUSTOMER_ORDER_CANCELED",
    entityType: "ORDER",
    entityId: orderId,
    reason: `Canceled by customer ${customer.email}`,
    correlationId: c.get("correlationId"),
  });

  return c.json({ canceled: true });
});
