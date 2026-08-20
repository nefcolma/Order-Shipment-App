import type { Order, Shipment, NormalizedShipmentStatus } from "../db/types";

export type CustomerOrderStage = "BEFORE" | "DURING" | "AFTER";

export interface CustomerOrderView {
  stage: CustomerOrderStage;
  friendlyStatus: string;
  canCancel: boolean;
  carrier: string | null;
  trackingNumber: string | null;
}

const DURING_STATUS_COPY: Partial<Record<NormalizedShipmentStatus, string>> = {
  LABEL_CREATED: "Shipping label created",
  PRE_TRANSIT: "Label created, awaiting carrier pickup",
  IN_TRANSIT: "In transit",
  OUT_FOR_DELIVERY: "Out for delivery",
  DELIVERY_EXCEPTION: "Delivery exception",
  ADDRESS_CHANGE_REQUIRED: "Delivery address needs to be confirmed",
  RETURN_TO_SENDER: "Shipment is being returned to sender",
  CANCELED: "Shipment canceled",
  UNKNOWN: "Shipment in progress",
};

/** Most-recently-created shipment wins when more than one exists for an order (e.g. a RETURN_TO_SENDER re-ship). */
function mostRecentShipment(shipments: Shipment[]): Shipment | null {
  if (shipments.length === 0) return null;
  return [...shipments].sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0] ?? null;
}

/**
 * The one place that decides what stage a customer sees and whether they
 * can still self-cancel. Reused by the anonymous /track endpoint, the
 * authenticated order-detail endpoint, and the cancel endpoint's own guard
 * so the three can never drift out of sync.
 *
 * canCancel is only ever true in the BEFORE stage — i.e. before a
 * `shipments` row exists at all. That's deliberately the same boundary
 * already used for admin order/import-batch deletion (worker/routes/
 * orders.ts, worker/routes/imports.ts): "no shipment row yet" is this
 * app's one shared definition of "nothing irreversible has happened yet".
 */
export function buildCustomerOrderView(order: Pick<Order, "order_status">, shipments: Shipment[]): CustomerOrderView {
  if (order.order_status === "CANCELED") {
    return { stage: "BEFORE", friendlyStatus: "Order canceled", canCancel: false, carrier: null, trackingNumber: null };
  }

  if (order.order_status === "HISTORICAL_UNRECONCILED") {
    return { stage: "AFTER", friendlyStatus: "Historical order", canCancel: false, carrier: null, trackingNumber: null };
  }

  const shipment = mostRecentShipment(shipments);

  if (!shipment) {
    return {
      stage: "BEFORE",
      friendlyStatus: "Your order is being prepared",
      canCancel: true,
      carrier: null,
      trackingNumber: null,
    };
  }

  if (shipment.normalized_status === "DELIVERED") {
    return {
      stage: "AFTER",
      friendlyStatus: "Delivered",
      canCancel: false,
      carrier: shipment.carrier,
      trackingNumber: shipment.tracking_number,
    };
  }

  return {
    stage: "DURING",
    friendlyStatus: DURING_STATUS_COPY[shipment.normalized_status] ?? "Shipment in progress",
    canCancel: false,
    carrier: shipment.carrier,
    trackingNumber: shipment.tracking_number,
  };
}
