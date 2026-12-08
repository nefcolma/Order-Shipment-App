import type { Kysely } from "kysely";
import type { Database, NormalizedShipmentStatus, OrderStatus, Shipment } from "../db/types";
import type { EasyPostTracker } from "./easypost";
import { normalizeEasyPostStatus, detectAddressChangeRequired } from "./shipmentStatus";
import { recordAudit } from "./audit";

const TRANSIT_PRECEDENCE: Record<string, number> = {
  NOT_CREATED: 0,
  LABEL_CREATED: 1,
  PRE_TRANSIT: 2,
  IN_TRANSIT: 3,
  OUT_FOR_DELIVERY: 4,
  DELIVERED: 5,
};

const LOCKING_STATUSES = new Set<NormalizedShipmentStatus>(["RETURN_TO_SENDER", "CANCELED"]);

/**
 * Spec: "eventos fuera de orden del proveedor nunca regresan el estado
 * canónico" (out-of-order provider events never regress the canonical
 * status). RETURN_TO_SENDER/CANCELED lock the shipment once reached — real
 * carriers do occasionally emit a stray later "in_transit" update after an
 * RTS scan, and that must not un-flag it. DELIVERY_EXCEPTION and
 * ADDRESS_CHANGE_REQUIRED are flaggable-but-not-locking: they can still be
 * followed by a normal DELIVERED (weather delay resolves, address gets
 * confirmed) without needing an admin override to clear them.
 */
export function shouldApplyNewStatus(current: NormalizedShipmentStatus, incoming: NormalizedShipmentStatus): boolean {
  if (LOCKING_STATUSES.has(current)) return false;
  if (LOCKING_STATUSES.has(incoming)) return true;
  if (incoming === "DELIVERY_EXCEPTION" || incoming === "ADDRESS_CHANGE_REQUIRED") return true;
  if (incoming === "UNKNOWN") return false;
  const currentRank = TRANSIT_PRECEDENCE[current] ?? -1;
  const incomingRank = TRANSIT_PRECEDENCE[incoming] ?? -1;
  return incomingRank >= currentRank;
}

export async function applyTrackerSnapshot(
  db: Kysely<Database>,
  shipment: Shipment,
  tracker: EasyPostTracker,
): Promise<{ updated: boolean; newAnomalies: string[] }> {
  const nowIso = new Date().toISOString();
  const incomingStatus = normalizeEasyPostStatus(tracker.status);
  const addressIssue = detectAddressChangeRequired(tracker);
  const newAnomalies: string[] = [];

  // Record any tracking_details entries we haven't stored yet.
  const existingEventTimes = new Set(
    (
      await db
        .selectFrom("shipment_events")
        .select(["event_time", "provider_status"])
        .where("shipment_id", "=", shipment.id)
        .execute()
    ).map((e) => `${e.event_time}|${e.provider_status ?? ""}`),
  );

  for (const detail of tracker.tracking_details ?? []) {
    const eventTime = detail.datetime ?? nowIso;
    const key = `${eventTime}|${detail.status ?? ""}`;
    if (existingEventTimes.has(key)) continue;

    await db
      .insertInto("shipment_events")
      .values({
        id: crypto.randomUUID(),
        shipment_id: shipment.id,
        provider_event_id: null, // webhook path fills this in from the Event envelope instead
        event_type: "tracking_detail",
        provider_status: detail.status ?? null,
        normalized_status: normalizeEasyPostStatus(detail.status),
        event_time: eventTime,
        raw_payload: JSON.stringify(detail),
      })
      .execute();
  }

  const applyStatus = shouldApplyNewStatus(shipment.normalized_status, incomingStatus);
  const patch: Record<string, unknown> = {
    provider_status: tracker.status,
    provider_detail: JSON.stringify({ carrier: tracker.carrier, public_url: tracker.public_url }),
    last_synced_at: nowIso,
    sync_stale: 0,
    updated_at: nowIso,
  };

  if (applyStatus) {
    patch.normalized_status = incomingStatus;
    // shipped_at was "the moment we first SAW the shipment moving", which for a
    // shipment synced days after staff marked it shipped means "today". The
    // Dashboard counts ship dates as `shipped_at ?? label_created_at`, and
    // label_created_at is already the real processed/ship date (staff mark,
    // Masterlist, or the moment an outside label was linked) — so stamping
    // "now" here silently moved every freshly-synced shipment into today's
    // count (seen repeatedly 2026-10-02/10-15, each time cleaned up by hand).
    // It is now only a fallback for a shipment that somehow has no label date.
    if (
      !shipment.shipped_at &&
      !shipment.label_created_at &&
      TRANSIT_PRECEDENCE[incomingStatus] !== undefined &&
      TRANSIT_PRECEDENCE[incomingStatus]! >= TRANSIT_PRECEDENCE.IN_TRANSIT!
    ) {
      patch.shipped_at = nowIso;
    }
    if (!shipment.delivered_at && incomingStatus === "DELIVERED") {
      patch.delivered_at = nowIso;
    }
  }

  if (incomingStatus === "RETURN_TO_SENDER" && !shipment.return_to_sender) {
    patch.return_to_sender = 1;
  }
  if (addressIssue && !shipment.address_change_required) {
    patch.address_change_required = 1;
  }

  await db.updateTable("shipments").set(patch).where("id", "=", shipment.id).execute();

  if (applyStatus || incomingStatus === "RETURN_TO_SENDER" || addressIssue) {
    await propagateStatusToOrder(db, shipment.order_id, incomingStatus, nowIso);
  }

  // Spec: return-to-sender is always high priority and creates an anomaly
  // immediately; address-change never silently overwrites the CET address —
  // it flags the shipment and requires an audited acknowledgment (handled
  // via a dedicated endpoint, not here).
  if (incomingStatus === "RETURN_TO_SENDER" && !shipment.return_to_sender) {
    const anomalyId = crypto.randomUUID();
    await db
      .insertInto("anomalies")
      .values({
        id: anomalyId,
        finding_type: "RETURN_TO_SENDER",
        scope: shipment.order_id,
        severity: "HIGH",
        confidence: 1,
        title: `Shipment returned to sender`,
        explanation: `EasyPost reported tracker ${tracker.id} (tracking ${tracker.tracking_code}) as return_to_sender.`,
        evidence: JSON.stringify({ shipmentId: shipment.id, trackerId: tracker.id, trackingCode: tracker.tracking_code }),
        recommended_action: "Review the order and coordinate a re-ship or resolution with operations.",
        affected_record_count: 1,
        generator_type: "RULE",
        generator_version: "1",
      })
      .execute();
    newAnomalies.push(anomalyId);
  }

  if (addressIssue && !shipment.address_change_required) {
    const anomalyId = crypto.randomUUID();
    await db
      .insertInto("anomalies")
      .values({
        id: anomalyId,
        finding_type: "ADDRESS_CHANGE_REQUIRED",
        scope: shipment.order_id,
        severity: "HIGH",
        confidence: 0.7,
        title: `Carrier reported a possible address issue`,
        explanation: `A tracking update for tracker ${tracker.id} mentioned an address correction/undeliverable-address message. The original CET address was NOT changed — this requires operations review and an audited confirmation.`,
        evidence: JSON.stringify({ shipmentId: shipment.id, trackerId: tracker.id, trackingDetails: tracker.tracking_details }),
        recommended_action: "Confirm the correct address with the recipient, then record the correction on the order (audited).",
        affected_record_count: 1,
        generator_type: "RULE",
        generator_version: "1",
      })
      .execute();
    newAnomalies.push(anomalyId);
  }

  if (newAnomalies.length > 0) {
    await recordAudit(db, {
      userId: null,
      action: "SHIPMENT_ANOMALY_DETECTED",
      entityType: "SHIPMENT",
      entityId: shipment.id,
      newValues: { anomalyIds: newAnomalies, providerStatus: tracker.status },
      reason: "Automatic detection from EasyPost tracking data",
    });
  }

  return { updated: applyStatus, newAnomalies };
}

const ORDER_POST_SHIPMENT_PRECEDENCE: Record<string, number> = {
  LABEL_CREATED: 1,
  IN_TRANSIT: 2,
  DELIVERED: 3,
};
const ORDER_LOCKING_STATUSES = new Set<OrderStatus>(["RETURN_TO_SENDER", "CANCELED"]);

function shipmentStatusToOrderStatus(status: NormalizedShipmentStatus): OrderStatus | null {
  switch (status) {
    case "NOT_CREATED":
    case "LABEL_CREATED":
      return "LABEL_CREATED";
    case "PRE_TRANSIT":
    case "IN_TRANSIT":
    case "OUT_FOR_DELIVERY":
      return "IN_TRANSIT";
    case "DELIVERED":
      return "DELIVERED";
    case "DELIVERY_EXCEPTION":
      return "DELIVERY_EXCEPTION";
    case "ADDRESS_CHANGE_REQUIRED":
      return "ADDRESS_CHANGE_REQUIRED";
    case "RETURN_TO_SENDER":
      return "RETURN_TO_SENDER";
    case "CANCELED":
      return "CANCELED";
    default:
      return null; // UNKNOWN: don't touch the order's status
  }
}

/**
 * Keeps orders.order_status in sync with shipment tracking so the order
 * itself (not just its shipment record) reflects reality — order search,
 * the dashboard, and the ship-history timeline all read order_status
 * directly. Uses the same "never regress, exceptions lock" shape as
 * shouldApplyNewStatus, but over the order's own (wider) status enum.
 */
export async function propagateStatusToOrder(
  db: Kysely<Database>,
  orderId: string,
  incomingShipmentStatus: NormalizedShipmentStatus,
  nowIso: string,
): Promise<void> {
  const mapped = shipmentStatusToOrderStatus(incomingShipmentStatus);
  if (!mapped) return;

  const order = await db.selectFrom("orders").select(["order_status"]).where("id", "=", orderId).executeTakeFirst();
  if (!order) return;

  const current = order.order_status;
  if (ORDER_LOCKING_STATUSES.has(current)) return; // locked, nothing auto-overrides it

  let shouldApply: boolean;
  if (ORDER_LOCKING_STATUSES.has(mapped)) {
    shouldApply = true;
  } else if (mapped === "DELIVERY_EXCEPTION" || mapped === "ADDRESS_CHANGE_REQUIRED") {
    shouldApply = true;
  } else {
    const currentRank = ORDER_POST_SHIPMENT_PRECEDENCE[current] ?? 0;
    const mappedRank = ORDER_POST_SHIPMENT_PRECEDENCE[mapped] ?? 0;
    shouldApply = mappedRank >= currentRank;
  }

  if (shouldApply && mapped !== current) {
    await db.updateTable("orders").set({ order_status: mapped, updated_at: nowIso }).where("id", "=", orderId).execute();
  }
}
