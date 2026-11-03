import type { ExpressionBuilder } from "kysely";
import type { Database } from "../db/types";

/**
 * "Old shipment" (2026-10-21): a shipment whose tracker is registered at EasyPost
 * but still `unknown` once the label is this many days old. EasyPost returns no
 * tracking events for a number that old (measured: every UPS/USPS tracker stuck at
 * `unknown` was 232+ days old, recent USPS labels track fine), so re-checking it
 * can never change anything. NOTE: that is EasyPost's limit, not necessarily the
 * carrier's — the owner checked FedEx's own site for a 196-day-old package and it
 * still showed "Delivered" while EasyPost had nothing (2026-10-21).
 *
 * It only ever applies to an `UNKNOWN` shipment — an old DELIVERED one keeps its
 * real status. The Shipped tab shows these as "Old shipment" and the status
 * refresh (button + 6-hourly Cron) skips them.
 */
export const OLD_SHIPMENT_DAYS = 150;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Labels created before this instant count as old (ISO string, comparable with `label_created_at`). */
export function oldShipmentCutoffIso(now: Date = new Date()): string {
  return new Date(now.getTime() - OLD_SHIPMENT_DAYS * DAY_MS).toISOString();
}

/**
 * True for an UNKNOWN shipment, registered with EasyPost (it was asked and
 * returned nothing — a number that was never registered says nothing about the
 * carrier), whose label is older than the cutoff.
 */
export function isOldShipment(
  shipment: { normalized_status: string; label_created_at: string | null; hasTracker: boolean | number },
  now: Date = new Date(),
): boolean {
  if (shipment.normalized_status !== "UNKNOWN") return false;
  if (!shipment.hasTracker) return false;
  if (!shipment.label_created_at) return false;
  return shipment.label_created_at < oldShipmentCutoffIso(now);
}

/**
 * SQL counterpart of `!isOldShipment` for queries that already require a
 * tracker: keeps everything except an UNKNOWN shipment older than the cutoff.
 * A missing `label_created_at` is kept (NULL must not silently drop the row).
 */
export function stillWorthRechecking(cutoffIso: string) {
  return (eb: ExpressionBuilder<Database, "shipments">) =>
    eb.or([
      eb("normalized_status", "!=", "UNKNOWN"),
      eb("label_created_at", "is", null),
      eb("label_created_at", ">=", cutoffIso),
    ]);
}
