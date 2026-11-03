import { describe, expect, it, vi, afterEach } from "vitest";
import { assertReadOnlyOdooMethod, getProductStockById, listSmartOrdersInvoices, OdooError } from "./odoo";

const config = { url: "https://odoo.example.test", db: "db", username: "user", apiKey: "key" };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("assertReadOnlyOdooMethod", () => {
  it("allows the read methods the app uses", () => {
    for (const m of ["search_read", "read", "search_count", "read_group", "fields_get", "search", "name_search", "name_get"]) {
      expect(() => assertReadOnlyOdooMethod(m)).not.toThrow();
    }
  });

  it("blocks every way of changing data in Odoo", () => {
    for (const m of ["create", "write", "unlink", "copy", "action_post", "button_draft", "button_cancel", "message_post", "action_confirm", "_create", "Write", " write", "read ", ""]) {
      expect(() => assertReadOnlyOdooMethod(m)).toThrow(OdooError);
    }
  });
});

/** Fake Odoo: answers authenticate, and records every execute_kw method it is asked to run. */
function fakeOdoo(handlers: Record<string, unknown>) {
  const methodsCalled: string[] = [];
  const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    const { service, method, args } = body.params;
    if (service === "common") return { ok: true, json: async () => ({ result: 7 }) };
    const kwMethod = args[4] as string;
    methodsCalled.push(kwMethod);
    return { ok: true, json: async () => ({ result: handlers[kwMethod] }) };
  });
  vi.stubGlobal("fetch", fetchMock);
  return { methodsCalled, fetchMock };
}

describe("existing Odoo reads still work through the guard", () => {
  it("getProductStockById only issues `read`", async () => {
    const { methodsCalled } = fakeOdoo({ read: [{ id: 1, name: "Smart Book", default_code: "81619", qty_available: 5, uom_name: "Unit" }] });
    const stock = await getProductStockById(config, 1);
    expect(stock?.qtyAvailable).toBe(5);
    expect(methodsCalled).toEqual(["read"]);
  });

  it("listSmartOrdersInvoices only issues search_read + read", async () => {
    const { methodsCalled } = fakeOdoo({
      search_read: [{ id: 10, name: "INV/1", invoice_date: "2026-10-15", invoice_date_due: false, amount_total: 71.32, payment_state: "paid", partner_id: [1, "Smart Cremation 8100"], invoice_line_ids: [100] }],
      read: [{ id: 100, name: "8100000000001 - 10/12/2026", move_id: [10, "INV/1"] }],
    });
    const { invoices } = await listSmartOrdersInvoices(config, 7, { limit: 10, offset: 0 });
    expect(invoices).toHaveLength(1);
    expect(methodsCalled).toEqual(["search_read", "read"]);
  });
});
