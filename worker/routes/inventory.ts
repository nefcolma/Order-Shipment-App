import { Hono } from "hono";
import { getProductStockById, OdooError, type OdooConfig } from "../lib/odoo";
import { requireAuth, type AppEnv } from "../middleware/auth";

export const inventoryRoutes = new Hono<AppEnv>();
inventoryRoutes.use("*", requireAuth);

// "Smartbook"'s real Odoo product.template id — taken directly from the
// record's own URL (.../web#id=3464&...&model=product.template), not
// searched by name, since Odoo product names aren't guaranteed unique and
// this page is only ever meant to track this one specific piece.
const SMARTBOOK_PRODUCT_TEMPLATE_ID = 3464;

function odooConfig(env: {
  ODOO_URL?: string;
  ODOO_DB?: string;
  ODOO_USERNAME?: string;
  ODOO_API_KEY?: string;
}): OdooConfig | null {
  if (!env.ODOO_URL || !env.ODOO_DB || !env.ODOO_USERNAME || !env.ODOO_API_KEY) return null;
  return { url: env.ODOO_URL, db: env.ODOO_DB, username: env.ODOO_USERNAME, apiKey: env.ODOO_API_KEY };
}

// Only ever returns the stock number (+ name/SKU/unit for display) — never
// the Odoo credentials themselves, which stay server-side in c.env and are
// never part of this (or any) JSON response.
inventoryRoutes.get("/smartbook", async (c) => {
  const config = odooConfig(c.env);
  if (!config) return c.json({ error: "ODOO_NOT_CONFIGURED", message: "Odoo credentials are not set up on this Worker." }, 500);

  try {
    const stock = await getProductStockById(config, SMARTBOOK_PRODUCT_TEMPLATE_ID);
    if (!stock) return c.json({ error: "NOT_FOUND", message: "Smartbook product was not found in Odoo." }, 404);
    return c.json(stock);
  } catch (err) {
    const message = err instanceof OdooError ? err.message : "Could not reach Odoo.";
    return c.json({ error: "ODOO_REQUEST_FAILED", message }, 502);
  }
});
