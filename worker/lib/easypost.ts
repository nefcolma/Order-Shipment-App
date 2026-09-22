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
export function listPurchasedShipments(apiKey: string, pageSize = 100, beforeId?: string, startDaysAgo = 30): Promise<ListShipmentsResult> {
  const beforeParam = beforeId ? `&before_id=${encodeURIComponent(beforeId)}` : "";
  const startDatetime = new Date(Date.now() - startDaysAgo * 86_400_000).toISOString();
  return request<ListShipmentsResult>(
    apiKey,
    "GET",
    `/shipments?purchased=true&page_size=${pageSize}&start_datetime=${encodeURIComponent(startDatetime)}${beforeParam}`,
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
