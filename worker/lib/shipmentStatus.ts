import type { NormalizedShipmentStatus } from "../db/types";
// Imported from easypostTypes.ts directly (not ./easypost) so this file
// stays free of easypost.ts's Buffer-using runtime code — masterlistImport.ts
// (which this file feeds normalizeEasyPostStatus to) is also loaded
// client-side in the browser, which has no Buffer global.
import type { EasyPostTracker } from "./easypostTypes";

/**
 * EasyPost Tracker.status values (per docs.easypost.com/docs/trackers):
 * unknown, pre_transit, in_transit, out_for_delivery, delivered,
 * available_for_pickup, return_to_sender, failure, cancelled, error.
 * Mapped onto our own normalized set (spec §5.4) — which has no dedicated
 * "available for pickup" bucket, so that's folded into OUT_FOR_DELIVERY
 * (closest real-world meaning: the package has reached the end of transit
 * and is waiting on the recipient) and "error" (EasyPost's own tracking
 * lookup failed, not necessarily the package) folds into UNKNOWN rather
 * than DELIVERY_EXCEPTION.
 */
const STATUS_MAP: Record<string, NormalizedShipmentStatus> = {
  unknown: "UNKNOWN",
  pre_transit: "PRE_TRANSIT",
  in_transit: "IN_TRANSIT",
  out_for_delivery: "OUT_FOR_DELIVERY",
  available_for_pickup: "OUT_FOR_DELIVERY",
  delivered: "DELIVERED",
  return_to_sender: "RETURN_TO_SENDER",
  failure: "DELIVERY_EXCEPTION",
  cancelled: "CANCELED",
  error: "UNKNOWN",
};

export function normalizeEasyPostStatus(providerStatus: string | null | undefined): NormalizedShipmentStatus {
  if (!providerStatus) return "UNKNOWN";
  return STATUS_MAP[providerStatus] ?? "UNKNOWN";
}

// Best-effort address-change detection: EasyPost has no dedicated top-level
// Tracker status for this (confirmed against their docs) — carriers surface
// it via free-text messages in tracking_details instead. This keyword list
// is a starting point, not exhaustive; refine once real carrier messages are
// observed in production (see CLAUDE.md).
const ADDRESS_ISSUE_KEYWORDS = [
  "address correction",
  "invalid address",
  "insufficient address",
  "unable to deliver as addressed",
  "undeliverable as addressed",
];

export function detectAddressChangeRequired(tracker: Pick<EasyPostTracker, "tracking_details">): boolean {
  return (tracker.tracking_details ?? []).some((detail) => {
    const text = `${detail.message ?? ""} ${detail.status_detail ?? ""}`.toLowerCase();
    return ADDRESS_ISSUE_KEYWORDS.some((kw) => text.includes(kw));
  });
}
