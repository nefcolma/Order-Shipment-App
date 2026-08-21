import { Hono } from "hono";
import { getDb } from "../db/client";
import { recordAudit } from "../lib/audit";
import { requireAuth, type AppEnv } from "../middleware/auth";

// Editable reference table behind the Shipments Dashboard's "Smart Charges"
// tab. Rows with a non-null `code` are read directly by the bulk shipping
// report generator (worker/lib/bulkShippingReport.ts) by that code — label
// and amount stay editable, but the row itself can't be deleted (see the
// DELETE handler below), since that would silently drop a product line
// from every future report.
export const smartChargesRoutes = new Hono<AppEnv>();
smartChargesRoutes.use("*", requireAuth);

smartChargesRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  const rows = await db.selectFrom("smart_charges").selectAll().orderBy("sort_order", "asc").execute();
  return c.json(rows);
});

smartChargesRoutes.post("/", async (c) => {
  const db = getDb(c.env.DB);
  const body = await c.req.json().catch(() => null);
  const label = typeof body?.label === "string" ? body.label.trim() : "";
  if (!label) return c.json({ error: "INVALID_INPUT", message: "label is required." }, 400);
  const amount = typeof body?.amount === "number" ? body.amount : null;
  const isHeader = body?.is_header === true;

  const maxRow = await db
    .selectFrom("smart_charges")
    .select(({ fn }) => fn.max("sort_order").as("max"))
    .executeTakeFirst();

  const id = crypto.randomUUID();
  const user = c.get("user");
  await db
    .insertInto("smart_charges")
    .values({
      id,
      sort_order: (maxRow?.max ?? 0) + 1,
      label,
      amount,
      is_header: isHeader ? 1 : 0,
      updated_by: user.id,
    })
    .execute();

  await recordAudit(db, {
    userId: user.id,
    action: "SMART_CHARGE_ADDED",
    entityType: "SMART_CHARGE",
    entityId: id,
    newValues: { label, amount, isHeader },
    correlationId: c.get("correlationId"),
  });

  const created = await db.selectFrom("smart_charges").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  return c.json(created, 201);
});

smartChargesRoutes.patch("/:id", async (c) => {
  const db = getDb(c.env.DB);
  const id = c.req.param("id");
  const existing = await db.selectFrom("smart_charges").selectAll().where("id", "=", id).executeTakeFirst();
  if (!existing) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const patch: { label?: string; amount?: number | null; is_header?: number } = {};
  if (typeof body?.label === "string" && body.label.trim()) patch.label = body.label.trim();
  if (body?.amount === null || typeof body?.amount === "number") patch.amount = body.amount;
  if (typeof body?.is_header === "boolean") patch.is_header = body.is_header ? 1 : 0;

  const user = c.get("user");
  await db
    .updateTable("smart_charges")
    .set({ ...patch, updated_at: new Date().toISOString(), updated_by: user.id })
    .where("id", "=", id)
    .execute();

  await recordAudit(db, {
    userId: user.id,
    action: "SMART_CHARGE_UPDATED",
    entityType: "SMART_CHARGE",
    entityId: id,
    previousValues: { label: existing.label, amount: existing.amount, isHeader: Boolean(existing.is_header) },
    newValues: patch,
    correlationId: c.get("correlationId"),
  });

  const updated = await db.selectFrom("smart_charges").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  return c.json(updated);
});

smartChargesRoutes.delete("/:id", async (c) => {
  const db = getDb(c.env.DB);
  const id = c.req.param("id");
  const existing = await db.selectFrom("smart_charges").selectAll().where("id", "=", id).executeTakeFirst();
  if (!existing) return c.json({ error: "NOT_FOUND" }, 404);
  if (existing.code) {
    return c.json(
      { error: "LINKED_TO_REPORTS", message: "This row is a product line used on the generated reports and can't be deleted." },
      409,
    );
  }

  await db.deleteFrom("smart_charges").where("id", "=", id).execute();

  await recordAudit(db, {
    userId: c.get("user").id,
    action: "SMART_CHARGE_DELETED",
    entityType: "SMART_CHARGE",
    entityId: id,
    previousValues: { label: existing.label, amount: existing.amount, isHeader: Boolean(existing.is_header) },
    correlationId: c.get("correlationId"),
  });

  return c.json({ deleted: true });
});
