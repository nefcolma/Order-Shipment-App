// Split out from easypost.ts so these can be imported without pulling in
// that file's runtime code (which uses Buffer, unavailable when this type
// is needed from a browser-portable context — see shipmentStatus.ts's
// import and worker/lib/masterlistImport.ts's header comment).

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
