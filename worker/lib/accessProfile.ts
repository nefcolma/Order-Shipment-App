/**
 * What the restricted "BILLING" access profile (users.access_profile, migration
 * 0022) is allowed to call. Deny-by-default: anything not matched here is
 * answered 403 by requireAuth (worker/middleware/auth.ts) before the route
 * runs, so a forgotten check in some individual route can never leak access —
 * most of the app's mutation endpoints are "any authenticated staff" (add
 * order, soft-delete, hold/release, ...) and a Billing user must reach none of
 * them.
 *
 * The profile is for the person who prepares the weekly invoices: the Billing
 * section, plus every Shipments tab to look at — and on Shipped only, to fix
 * remarks / invoice flag / tracking numbers — plus Report History to view and
 * download the reports Logistics generated. Never to add, delete, cancel,
 * re-hold or reserve orders, and never to generate or void reports.
 *
 * Paths are matched relative to /api/v1 with a trailing slash ignored.
 */
type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

const ANY: Method[] = ["GET", "POST", "PATCH", "PUT", "DELETE"];

const RULES: Array<{ methods: Method[]; path: RegExp }> = [
  // Own session.
  { methods: ["GET"], path: /^\/auth\/me$/ },
  { methods: ["POST"], path: /^\/auth\/logout$/ },
  { methods: ["POST"], path: /^\/auth\/change-password$/ },
  // The Billing section — its router applies its own finer rules.
  { methods: ANY, path: /^\/billing(\/.*)?$/ },
  // Smart Monthly Numbers, read-only: the report and its Excel export. Changing the threshold stays blocked.
  { methods: ["GET"], path: /^\/smart-monthly(\/export)?$/ },
  // Shipments: all three tabs can be read (For Shipping, Shipped, Removed /
  // Cancelled, plus the search hint and the "Last synced" label) — but only
  // Shipped has edits, the three the owner allowed. No refresh/reserve/report
  // endpoint is listed, so those stay blocked.
  { methods: ["GET"], path: /^\/shipments-dashboard\/(for-shipping|shipped|removed-cancelled|locate|sync-status)$/ },
  // Excel export of the Shipped list (same filters, read-only) — for reconciling invoices.
  { methods: ["GET"], path: /^\/shipments-dashboard\/shipped\/export$/ },
  // Same for the For Shipping list (2026-10-28).
  { methods: ["GET"], path: /^\/shipments-dashboard\/for-shipping\/export$/ },
  { methods: ["PATCH"], path: /^\/orders\/[^/]+\/remarks$/ },
  { methods: ["PATCH"], path: /^\/orders\/[^/]+\/invoice$/ },
  { methods: ["PATCH"], path: /^\/shipments\/[^/]+\/tracking-number$/ },
  { methods: ["POST"], path: /^\/shipments\/[^/]+\/dismiss-sync-flag$/ },
  // Report History (read-only): see the generated batches and download their files.
  // Batch and report ids are UUIDs, which keeps `/shipping-batches/preview` and
  // `/shipping-batches/todays-report` (the live report generators) out of reach;
  // generating, reserving and voiding are POSTs and stay blocked.
  { methods: ["GET"], path: /^\/shipping-batches$/ },
  { methods: ["GET"], path: /^\/shipping-batches\/[0-9a-fA-F-]{36}$/ },
  { methods: ["GET"], path: /^\/shipping-batches\/[0-9a-fA-F-]{36}\/reports\/download-all$/ },
  { methods: ["GET"], path: /^\/shipping-batches\/[0-9a-fA-F-]{36}\/reports\/[0-9a-fA-F-]{36}\/download$/ },
];

export function isAllowedForBillingProfile(method: string, fullPath: string): boolean {
  const path = fullPath.replace(/^\/api\/v1/, "").replace(/\/+$/, "") || "/";
  const m = method.toUpperCase() as Method;
  return RULES.some((rule) => rule.methods.includes(m) && rule.path.test(path));
}
