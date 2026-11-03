import type { Kysely } from "kysely";
import type { Database, Shipment } from "../db/types";
import { listTrackersByCode, type EasyPostTracker } from "./easypost";
import { applyTrackerSnapshot } from "./shipmentSync";
import { recordAudit } from "./audit";

/**
 * Recovering the tracking history of shipments whose tracker came back empty
 * (2026-10-21). Staff type a number onto an order, the app registers a NEW tracker
 * for it, and for an old shipment that tracker is `unknown` with no events — yet
 * when the label was bought through EasyPost, the ORIGINAL tracker still holds the
 * full history (verified: Phillips UPS 1ZGH…4070, label 2026-01-30, original
 * tracker `delivered` with 11 events, the one we created today `unknown`, 0 events).
 * Listing trackers by tracking code (listTrackersByCode) returns both; this picks
 * the one with data and points the shipment at it.
 */

/** Only shipments at least this old are looked up — a fresh label with no scan yet is legitimately `unknown`. */
export const RECOVERY_MIN_AGE_DAYS = 14;

/**
 * The tracker that actually has data for a tracking code: not the one the shipment
 * already points at, and not an empty `unknown` one. With several, the one with the
 * most events (then the most recently updated) wins.
 */
export function pickOriginalTracker(trackers: EasyPostTracker[], ownTrackerId: string | null | undefined): EasyPostTracker | null {
  let best: EasyPostTracker | null = null;
  let bestEvents = -1;
  for (const t of trackers) {
    if (t.id === ownTrackerId) continue;
    const events = t.tracking_details?.length ?? 0;
    if (t.status === "unknown" && events === 0) continue;
    if (!best || events > bestEvents || (events === bestEvents && (t.updated_at ?? "") > (best.updated_at ?? ""))) {
      best = t;
      bestEvents = events;
    }
  }
  return best;
}

/**
 * Looks for the original tracker of a shipment's tracking number and, when one
 * with data exists, re-points the shipment at it and applies its snapshot (status,
 * events, and the order's own status through the usual propagation). Throws on an
 * EasyPost error so the caller can count/retry it.
 */
export async function recoverShipmentHistory(
  db: Kysely<Database>,
  apiKey: string,
  shipment: Shipment,
  userId: string | null,
): Promise<"RECOVERED" | "NOTHING_FOUND"> {
  const code = shipment.tracking_number?.trim();
  if (!code) return "NOTHING_FOUND";

  const { trackers } = await listTrackersByCode(apiKey, code);
  const original = pickOriginalTracker(trackers, shipment.provider_tracker_id);
  if (!original) return "NOTHING_FOUND";

  await db
    .updateTable("shipments")
    .set({
      provider: "EASYPOST",
      provider_tracker_id: original.id,
      provider_shipment_id: original.shipment_id ?? shipment.provider_shipment_id,
      carrier: original.carrier ?? shipment.carrier,
      sync_flag: "UPDATED",
      updated_at: new Date().toISOString(),
    })
    .where("id", "=", shipment.id)
    .execute();
  const reloaded = await db.selectFrom("shipments").selectAll().where("id", "=", shipment.id).executeTakeFirstOrThrow();
  await applyTrackerSnapshot(db, reloaded, original);

  await recordAudit(db, {
    userId,
    action: "SHIPMENT_HISTORY_RECOVERED_FROM_EASYPOST",
    entityType: "SHIPMENT",
    entityId: shipment.id,
    reason: `Found the original EasyPost tracker ${original.id} (created ${original.created_at.slice(0, 10)}) for tracking number ${code}; the tracker created later was empty.`,
    previousValues: { trackerId: shipment.provider_tracker_id, status: shipment.normalized_status },
    newValues: { trackerId: original.id, providerStatus: original.status, events: original.tracking_details?.length ?? 0 },
  });
  return "RECOVERED";
}
