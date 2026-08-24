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

export interface EasyPostTrackingDetail {
  object: string;
  message: string | null;
  status: string | null;
  status_detail: string | null;
  datetime: string | null;
  tracking_location?: { city: string | null; state: string | null; country: string | null; zip: string | null };
}

export interface EasyPostTracker {
  id: string;
  object: "Tracker";
  mode: "test" | "production";
  tracking_code: string;
  status: string;
  status_detail: string | null;
  created_at: string;
  updated_at: string;
  signed_by: string | null;
  weight: number | null;
  est_delivery_date: string | null;
  shipment_id: string | null;
  carrier: string | null;
  public_url: string | null;
  tracking_details: EasyPostTrackingDetail[];
  carrier_detail: Record<string, unknown> | null;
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
export function listPurchasedShipments(apiKey: string, pageSize = 100, beforeId?: string): Promise<ListShipmentsResult> {
  const beforeParam = beforeId ? `&before_id=${encodeURIComponent(beforeId)}` : "";
  return request<ListShipmentsResult>(apiKey, "GET", `/shipments?purchased=true&page_size=${pageSize}${beforeParam}`);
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
