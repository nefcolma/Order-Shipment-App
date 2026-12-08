// Re-exported for backward compatibility — the actual definitions live in
// easypostTypes.ts so they can be imported without this file's Buffer-using
// runtime code (see that file's header comment).
import type { EasyPostTrackingDetail, EasyPostTracker } from "./easypostTypes";
export type { EasyPostTrackingDetail, EasyPostTracker };

const BASE_URL = "https://api.easypost.com/v2";

export class EasyPostError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown) {
    super(`EasyPost API error (${status})`);
    this.status = status;
    this.body = body;
  }
}

function authHeader(apiKey: string): string {
  // EasyPost uses HTTP Basic Auth with the API key as username, no password.
  return `Basic ${Buffer.from(`${apiKey}:`).toString("base64")}`;
}

async function request<T>(apiKey: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: authHeader(apiKey),
      "Content-Type": "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const responseBody = await res.json().catch(() => null);
  if (!res.ok) throw new EasyPostError(res.status, responseBody);
  return responseBody as T;
}

export function createTracker(apiKey: string, trackingCode: string, carrier?: string): Promise<EasyPostTracker> {
  return request<EasyPostTracker>(apiKey, "POST", "/trackers", {
    tracker: { tracking_code: trackingCode, carrier: carrier || undefined },
  });
}

export function getTracker(apiKey: string, trackerId: string): Promise<EasyPostTracker> {
  return request<EasyPostTracker>(apiKey, "GET", `/trackers/${trackerId}`);
}

export interface ListTrackersResult {
  trackers: EasyPostTracker[];
  has_more: boolean;
}

/**
 * Every tracker EasyPost holds for ONE tracking code across a date window
 * (found 2026-10-21). A label bought through EasyPost keeps its ORIGINAL tracker —
 * with the whole scan history — for good, but a tracker this app creates later for
 * the same number (typing it on an order) is a brand-new, empty one: for a
 * shipment that old EasyPost returns `unknown` with no events on that new tracker.
 * Listing by code returns BOTH. Like List Shipments, the endpoint only looks at
 * the last month unless `start_datetime` is given (and then needs `end_datetime`),
 * which is why a plain `?tracking_code=` call only ever showed the new, empty one.
 */
export function listTrackersByCode(apiKey: string, trackingCode: string, startDaysAgo = 400): Promise<ListTrackersResult> {
  const start = new Date(Date.now() - startDaysAgo * 86_400_000).toISOString();
  const end = new Date(Date.now() + 86_400_000).toISOString();
  return request<ListTrackersResult>(
    apiKey,
    "GET",
    `/trackers?tracking_code=${encodeURIComponent(trackingCode)}&start_datetime=${encodeURIComponent(start)}&end_datetime=${encodeURIComponent(end)}&page_size=20`,
  );
}

export interface EasyPostAddress {
  name: string | null;
  street1: string | null;
  street2: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
}

export interface EasyPostShipment {
  id: string;
  to_address: EasyPostAddress | null;
  tracking_code: string | null;
  /** Free text set by whoever bought the label; Odoo writes "<source> - <WH>/OUT/<n>". See labelSource.ts. */
  reference?: string | null;
}

// Bare Trackers (registered directly from EasyPost's web panel when buying
// a label) carry no recipient name/address themselves — only a Shipment
// object does. When a Tracker has a shipment_id, this fetches the full
// Shipment so its to_address can be used to auto-match an unrecognized
// tracker event back to one of our own orders (see
// worker/lib/shipmentAutoLink.ts).
export function getShipment(apiKey: string, shipmentId: string): Promise<EasyPostShipment> {
  return request<EasyPostShipment>(apiKey, "GET", `/shipments/${shipmentId}`);
}

export interface EasyPostShipmentWithTracker extends EasyPostShipment {
  tracker: EasyPostTracker | null;
}

export interface ListShipmentsResult {
  shipments: EasyPostShipmentWithTracker[];
  has_more: boolean;
}

// The List Shipments response embeds each Shipment's full Tracker object
// directly (confirmed via a real read-only account lookup) — one call
// gets both the recipient address and the live tracking snapshot for
// every recently-purchased label, which is what the manual "Sync now"
// action's active-search pass needs, without a getShipment round-trip
// per candidate.
//
// Real bug found 2026-09-08: EasyPost's own docs confirm `start_datetime`
// defaults to 1 month ago when omitted — this endpoint was *always*
// silently scoped to the last 30 days, regardless of how many pages were
// requested. Raising MAX_SEARCH_PAGES (searchForNewLabels, in
// shipmentsDashboard.ts) alone couldn't reach anything older than that;
// confirmed directly against real production, where a full 30-day search
// (1,693 shipments, `has_more: false` — the whole window, not a page
// limit) still found zero matches for real stuck orders. `startDaysAgo`
// now explicitly widens that window; the caller picks how far back based
// on what it's searching for.
//
// SECOND bug in that same fix, found 2026-10-16: passing `start_datetime`
// WITHOUT an `end_datetime` makes EasyPost's window end one month AFTER the
// start, not at "now" — so a 180-day lookback silently scanned only
// [now-180d, now-150d] (verified against the real account: start=180d ago
// returned newest = mid-May, while the same call with end_datetime=now
// returned today's labels). Every "Refresh tracking"/"Sync now" run since
// 2026-09-08 therefore searched a month that was months old and could never
// match a recent label. `end_datetime` is now always sent explicitly.
export function listPurchasedShipments(
  apiKey: string,
  pageSize = 100,
  beforeId?: string,
  startDaysAgo = 30,
  endDaysAgo = 0,
): Promise<ListShipmentsResult> {
  const beforeParam = beforeId ? `&before_id=${encodeURIComponent(beforeId)}` : "";
  const startDatetime = new Date(Date.now() - startDaysAgo * 86_400_000).toISOString();
  const endDatetime = new Date(Date.now() - endDaysAgo * 86_400_000).toISOString();
  return request<ListShipmentsResult>(
    apiKey,
    "GET",
    `/shipments?purchased=true&page_size=${pageSize}&start_datetime=${encodeURIComponent(startDatetime)}&end_datetime=${encodeURIComponent(endDatetime)}${beforeParam}`,
  );
}

export interface CreateWebhookResult {
  id: string;
  url: string;
  disabled_at: string | null;
}

export function createWebhook(apiKey: string, url: string, webhookSecret: string): Promise<CreateWebhookResult> {
  return request<CreateWebhookResult>(apiKey, "POST", "/webhooks", {
    webhook: { url, webhook_secret: webhookSecret },
  });
}
