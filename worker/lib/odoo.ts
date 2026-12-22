// Minimal read-only Odoo JSON-RPC client — what the Inventory page
// (worker/routes/inventory.ts) and the Invoices sync need: authenticate, then
// read. No write methods exist here on purpose, and since 2026-10-19 a
// method allowlist (READ_ONLY_ODOO_METHODS, below) makes writing impossible
// even by mistake. Credentials (worker/env.ts's ODOO_URL/ODOO_DB/ODOO_USERNAME/
// ODOO_API_KEY) are passed in per-call from the caller's `c.env` — this
// file never reads them from anywhere else, and nothing here ever
// returns them to the frontend.

export interface OdooConfig {
  url: string;
  db: string;
  username: string;
  apiKey: string;
}

export class OdooError extends Error {
  constructor(message: string) {
    super(`Odoo API error: ${message}`);
  }
}

/**
 * The ONLY Odoo model methods this app may ever call. Added 2026-10-19 ahead of
 * the Billing section: the API key in ODOO_API_KEY belongs to a user with full
 * Accounting-Advisor / Sales-Administrator rights (checked read-only on
 * 2026-10-19), so the key itself would allow creating, editing, posting or
 * deleting real invoices. Until someone decides, explicitly, that this app may
 * write to Odoo, that must be impossible from the code too — not just
 * "nothing happens to call it". Every `execute_kw` call goes through
 * executeKwWithUid below, which refuses anything not on this list BEFORE a
 * request is made.
 *
 * To ever allow a write, add the specific method here in its own reviewed
 * change (and prefer a separate, restricted Odoo user + a test database first).
 */
const READ_ONLY_ODOO_METHODS: ReadonlySet<string> = new Set([
  "search_read",
  "read",
  "search_count",
  "read_group",
  "fields_get",
  "search",
  "name_search",
  "name_get",
]);

export function assertReadOnlyOdooMethod(method: string): void {
  if (!READ_ONLY_ODOO_METHODS.has(method)) {
    throw new OdooError(`blocked — "${method}" is not a read-only method. This app is read-only against Odoo (see READ_ONLY_ODOO_METHODS in worker/lib/odoo.ts).`);
  }
}

let jsonRpcId = 0;
function nextId(): number {
  jsonRpcId += 1;
  return jsonRpcId;
}

async function jsonRpcCall<T>(baseUrl: string, service: string, method: string, args: unknown[]): Promise<T> {
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/jsonrpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "call",
      params: { service, method, args },
      id: nextId(),
    }),
  });

  if (!res.ok) throw new OdooError(`HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as { result?: T; error?: { message?: string; data?: { message?: string } } } | null;
  if (!body) throw new OdooError("non-JSON response");
  if (body.error) throw new OdooError(body.error.data?.message ?? body.error.message ?? "unknown error");
  return body.result as T;
}

/**
 * Returns the authenticated user id ("uid"), Odoo's own term for it —
 * required as an arg on every subsequent call. Exported so a caller
 * making many calls in one request (e.g. the invoice sync's pagination
 * loop) can authenticate once and reuse the same uid, instead of paying
 * for a fresh authenticate round trip on every single read — see
 * executeKwWithUid below.
 */
export async function authenticate(config: OdooConfig): Promise<number> {
  const uid = await jsonRpcCall<number | false>(config.url, "common", "authenticate", [config.db, config.username, config.apiKey, {}]);
  if (!uid) throw new OdooError("authentication failed — check ODOO_DB/ODOO_USERNAME/ODOO_API_KEY");
  return uid;
}

/**
 * Real bug found 2026-09-04: the original `executeKw` re-authenticated on
 * *every single call*, which is harmless for a one-off lookup
 * (getProductStockById) but meant the invoice sync's real ~23-page loop
 * made roughly double the Odoo round trips it needed (an authenticate +
 * the real call, for every one of ~3 Odoo calls per page) — slow enough in
 * real production (much higher latency to Odoo than from a local machine)
 * that a real sync attempt failed partway through (3,400 of 4,490 checked)
 * with a generic fetch failure. Use this version — pass an already-known
 * uid — for any call site that makes more than one Odoo call per request.
 */
async function executeKwWithUid<T>(config: OdooConfig, uid: number, model: string, method: string, args: unknown[], kwargs: Record<string, unknown> = {}): Promise<T> {
  assertReadOnlyOdooMethod(method);
  return jsonRpcCall<T>(config.url, "object", "execute_kw", [config.db, uid, config.apiKey, model, method, args, kwargs]);
}

/** Convenience for a single-call use (like Inventory's own one-off lookup) — authenticates once, then makes the one call. */
async function executeKw<T>(config: OdooConfig, model: string, method: string, args: unknown[], kwargs: Record<string, unknown> = {}): Promise<T> {
  const uid = await authenticate(config);
  return executeKwWithUid<T>(config, uid, model, method, args, kwargs);
}

/** Retries a flaky Odoo call up to 2 extra times with a short delay — a real, external SaaS instance under sustained sequential load can drop a connection occasionally; one bad page shouldn't fail an entire multi-page sync. */
async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 500 * (i + 1)));
    }
  }
  throw lastErr;
}

export interface OdooInvoiceLine {
  id: number;
  name: string;
  /** "[18570] Scheme of Smart USA URN"; null for a line without a product. */
  product: string | null;
  quantity: number;
  unitPrice: number;
}

export interface OdooInvoice {
  id: number;
  name: string;
  invoiceDate: string | null;
  invoiceDateDue: string | null;
  amountTotal: number;
  paymentState: string;
  partnerName: string | null;
  lines: OdooInvoiceLine[];
}

/**
 * The "Smart Orders" source is this app's own cremation-order business —
 * the same Odoo account also carries Updurns' unrelated general-retail
 * invoices (source "UPD Urns Store", "web", etc., ~62,000 of the account's
 * 66,338 total account.move records), which this function deliberately
 * never fetches or returns. Confirmed with the user before building this
 * (2026-09-03) — same "only ever look at what's actually ours" precedent
 * already established for the shared EasyPost account.
 *
 * Paginated (the real count is ~4,490 posted invoices, too many for one
 * call) and batches the line-item read for a whole page in one call rather
 * than one request per invoice — the same "batch, don't loop" fix already
 * learned the hard way for EasyPost's List Shipments (see
 * worker/lib/shipmentAutoLink.ts's paging notes).
 */
const SMART_ORDERS_INVOICE_DOMAIN = [
  ["move_type", "=", "out_invoice"],
  ["state", "=", "posted"],
  ["source_id.name", "=", "Smart Orders"],
];

/** One authenticate call for the whole sync, reused by every page — see the fix note on executeKwWithUid above. */
export async function getOdooUid(config: OdooConfig): Promise<number> {
  return authenticate(config);
}

export async function countSmartOrdersInvoices(config: OdooConfig, uid: number): Promise<number> {
  return withRetry(() => executeKwWithUid<number>(config, uid, "account.move", "search_count", [SMART_ORDERS_INVOICE_DOMAIN]));
}

export async function listSmartOrdersInvoices(
  config: OdooConfig,
  uid: number,
  opts: { limit: number; offset: number },
): Promise<{ invoices: OdooInvoice[] }> {
  const domain = SMART_ORDERS_INVOICE_DOMAIN;

  const rows = await withRetry(() =>
    executeKwWithUid<
      Array<{
        id: number;
        name: string;
        invoice_date: string | false;
        invoice_date_due: string | false;
        amount_total: number;
        payment_state: string;
        partner_id: [number, string] | false;
        invoice_line_ids: number[];
      }>
    >(config, uid, "account.move", "search_read", [domain], {
      fields: ["name", "invoice_date", "invoice_date_due", "amount_total", "payment_state", "partner_id", "invoice_line_ids"],
      limit: opts.limit,
      offset: opts.offset,
      order: "id asc",
    }),
  );

  const allLineIds = rows.flatMap((r) => r.invoice_line_ids);
  const lineRows = allLineIds.length
    ? await withRetry(() =>
        executeKwWithUid<Array<{ id: number; name: string; move_id: [number, string]; product_id: [number, string] | false; quantity: number; price_unit: number }>>(config, uid, "account.move.line", "read", [allLineIds], {
          fields: ["name", "move_id", "product_id", "quantity", "price_unit"],
        }),
      )
    : [];
  const linesByMoveId = new Map<number, OdooInvoiceLine[]>();
  for (const l of lineRows) {
    const moveId = l.move_id[0];
    const list = linesByMoveId.get(moveId) ?? [];
    list.push({ id: l.id, name: l.name, product: l.product_id ? l.product_id[1] : null, quantity: l.quantity, unitPrice: l.price_unit });
    linesByMoveId.set(moveId, list);
  }

  const invoices: OdooInvoice[] = rows.map((r) => ({
    id: r.id,
    name: r.name,
    invoiceDate: r.invoice_date || null,
    invoiceDateDue: r.invoice_date_due || null,
    amountTotal: r.amount_total,
    paymentState: r.payment_state,
    partnerName: r.partner_id ? r.partner_id[1] : null,
    lines: linesByMoveId.get(r.id) ?? [],
  }));

  return { invoices };
}

export interface OdooProductStock {
  id: number;
  name: string;
  defaultCode: string | null;
  qtyAvailable: number;
  uomName: string | null;
}

/** Reads one product.template's current on-hand stock by its Odoo record id (found directly from the record's own URL, e.g. .../web#id=3464&...&model=product.template). */
export async function getProductStockById(config: OdooConfig, productTemplateId: number): Promise<OdooProductStock | null> {
  const rows = await executeKw<Array<{ id: number; name: string; default_code: string | false; qty_available: number; uom_name: string | false }>>(
    config,
    "product.template",
    "read",
    [[productTemplateId]],
    { fields: ["name", "default_code", "qty_available", "uom_name"] },
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    defaultCode: row.default_code || null,
    qtyAvailable: row.qty_available,
    uomName: row.uom_name || null,
  };
}
