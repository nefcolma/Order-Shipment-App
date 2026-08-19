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
