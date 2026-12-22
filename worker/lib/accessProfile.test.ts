import { describe, expect, it } from "vitest";
import { isAllowedForBillingProfile } from "./accessProfile";

const ok = (m: string, p: string) => isAllowedForBillingProfile(m, p);

describe("isAllowedForBillingProfile", () => {
  it("allows the Billing section and the person's own session", () => {
    expect(ok("GET", "/api/v1/billing/overview")).toBe(true);
    expect(ok("POST", "/api/v1/billing/invoices/abc/issue")).toBe(true);
    expect(ok("POST", "/api/v1/billing/odoo-sync")).toBe(true);
    expect(ok("GET", "/api/v1/billing")).toBe(true);
    expect(ok("GET", "/api/v1/auth/me")).toBe(true);
    expect(ok("POST", "/api/v1/auth/logout")).toBe(true);
    expect(ok("POST", "/api/v1/auth/change-password")).toBe(true);
  });

  it("allows viewing every Shipments tab and the three permitted Shipped edits", () => {
    expect(ok("GET", "/api/v1/shipments-dashboard/shipped")).toBe(true);
    expect(ok("GET", "/api/v1/shipments-dashboard/for-shipping")).toBe(true);
    expect(ok("GET", "/api/v1/shipments-dashboard/removed-cancelled")).toBe(true);
    expect(ok("GET", "/api/v1/shipments-dashboard/locate")).toBe(true);
    expect(ok("GET", "/api/v1/shipments-dashboard/shipped/export")).toBe(true);
    expect(ok("GET", "/api/v1/smart-monthly")).toBe(true);
    expect(ok("GET", "/api/v1/smart-monthly/export")).toBe(true);
    expect(ok("PATCH", "/api/v1/smart-monthly/threshold")).toBe(false);
    expect(ok("POST", "/api/v1/shipments-dashboard/shipped/export")).toBe(false);
    expect(ok("GET", "/api/v1/shipments-dashboard/shipped/export/extra")).toBe(false);
    expect(ok("GET", "/api/v1/shipments-dashboard/for-shipping/export")).toBe(true);
    expect(ok("POST", "/api/v1/shipments-dashboard/for-shipping/export")).toBe(false);
    expect(ok("GET", "/api/v1/shipments-dashboard/for-shipping/export/extra")).toBe(false);
    expect(ok("GET", "/api/v1/shipments-dashboard/removed-cancelled/export")).toBe(false);
    expect(ok("GET", "/api/v1/shipments-dashboard/sync-status")).toBe(true);
    expect(ok("PATCH", "/api/v1/orders/abc-123/remarks")).toBe(true);
    expect(ok("PATCH", "/api/v1/orders/abc-123/invoice")).toBe(true);
    expect(ok("PATCH", "/api/v1/shipments/abc-123/tracking-number")).toBe(true);
    expect(ok("POST", "/api/v1/shipments/abc-123/dismiss-sync-flag")).toBe(true);
  });

  it("allows Report History read-only: the list, a batch, its files and the ZIP", () => {
    const batch = "0e4b8a1c-5d2f-4b7e-9c3a-1f6d8e2b7a90";
    const file = "9a1c3e5f-7b2d-4f60-8a4c-2d6e8f0a1b35";
    expect(ok("GET", "/api/v1/shipping-batches")).toBe(true);
    expect(ok("GET", `/api/v1/shipping-batches/${batch}`)).toBe(true);
    expect(ok("GET", `/api/v1/shipping-batches/${batch}/reports/download-all`)).toBe(true);
    expect(ok("GET", `/api/v1/shipping-batches/${batch}/reports/${file}/download`)).toBe(true);
    // never the way to create, reserve, void or live-generate
    expect(ok("POST", "/api/v1/shipping-batches")).toBe(false);
    expect(ok("POST", "/api/v1/invoices/sync")).toBe(false); // the Billing page has its own /billing/odoo-sync
    expect(ok("POST", `/api/v1/shipping-batches/${batch}/void`)).toBe(false);
    expect(ok("GET", "/api/v1/shipping-batches/preview")).toBe(false);
    expect(ok("GET", "/api/v1/shipping-batches/todays-report")).toBe(false);
    expect(ok("GET", "/api/v1/shipping-batches/todays-report/SMART_COMBINED")).toBe(false);
    expect(ok("PATCH", `/api/v1/shipping-batches/${batch}`)).toBe(false);
    expect(ok("DELETE", `/api/v1/shipping-batches/${batch}`)).toBe(false);
    expect(ok("GET", `/api/v1/shipping-batches/${batch}/extra`)).toBe(false);
  });

  it("blocks every way of adding, deleting, cancelling, re-holding or reserving orders and of generating reports", () => {
    expect(ok("POST", "/api/v1/shipments-dashboard/refresh-tracking")).toBe(false);
    expect(ok("POST", "/api/v1/shipments-dashboard/todays-report")).toBe(false);
    expect(ok("GET", "/api/v1/shipping-batches/todays-report")).toBe(false);
    expect(ok("POST", "/api/v1/shipping-batches/todays-report/persist")).toBe(false);
    expect(ok("GET", "/api/v1/shipping-batches/preview")).toBe(false);
    expect(ok("POST", "/api/v1/orders")).toBe(false);
    expect(ok("POST", "/api/v1/orders/mark-shipped")).toBe(false);
    expect(ok("POST", "/api/v1/orders/abc/soft-delete")).toBe(false);
    expect(ok("POST", "/api/v1/orders/abc/restore")).toBe(false);
    expect(ok("DELETE", "/api/v1/orders/abc")).toBe(false);
    expect(ok("PATCH", "/api/v1/orders/abc/status")).toBe(false);
    expect(ok("PATCH", "/api/v1/orders/abc/eligible-ship-date")).toBe(false);
    // Editing a delivery address (2026-10-30) is a full-staff action: the Billing profile may not.
    expect(ok("PATCH", "/api/v1/orders/abc/address")).toBe(false);
    // So is editing the recipient name (2026-11-09).
    expect(ok("PATCH", "/api/v1/orders/abc/recipient-name")).toBe(false);
    expect(ok("POST", "/api/v1/orders/abc/name-conflicts/x/resolve")).toBe(false);
    expect(ok("POST", "/api/v1/shipping-batches")).toBe(false);
    expect(ok("GET", "/api/v1/dashboard")).toBe(false);
    expect(ok("GET", "/api/v1/invoices")).toBe(false);
    expect(ok("GET", "/api/v1/admin/users")).toBe(false);
    expect(ok("POST", "/api/v1/imports/cet")).toBe(false);
  });

  it("is method-sensitive and anchored (no prefix/suffix tricks)", () => {
    expect(ok("GET", "/api/v1/orders/abc/remarks")).toBe(false);
    expect(ok("DELETE", "/api/v1/shipments/abc/tracking-number")).toBe(false);
    expect(ok("PATCH", "/api/v1/orders/abc/remarks/extra")).toBe(false);
    expect(ok("PATCH", "/api/v1/orders//remarks")).toBe(false);
    expect(ok("GET", "/api/v1/billingx")).toBe(false);
    expect(ok("GET", "/api/v1/shipments-dashboard/shipped/extra")).toBe(false);
    expect(ok("POST", "/api/v1/shipments-dashboard/for-shipping")).toBe(false);
    expect(ok("GET", "/api/v1/shipments-dashboard/shipped/")).toBe(true); // trailing slash is the same route
  });
});
