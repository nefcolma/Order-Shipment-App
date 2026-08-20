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
  LABEL_CREATED: "Etiqueta de envío creada",
  PRE_TRANSIT: "Etiqueta creada, en espera del transportista",
  IN_TRANSIT: "En camino",
  OUT_FOR_DELIVERY: "En reparto",
  DELIVERY_EXCEPTION: "Incidencia con la entrega",
  ADDRESS_CHANGE_REQUIRED: "Se requiere confirmar la dirección de entrega",
  RETURN_TO_SENDER: "El envío está siendo devuelto al remitente",
  CANCELED: "Envío cancelado",
  UNKNOWN: "En proceso de envío",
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
    return { stage: "BEFORE", friendlyStatus: "Pedido cancelado", canCancel: false, carrier: null, trackingNumber: null };
  }

  if (order.order_status === "HISTORICAL_UNRECONCILED") {
    return { stage: "AFTER", friendlyStatus: "Pedido histórico", canCancel: false, carrier: null, trackingNumber: null };
  }

  const shipment = mostRecentShipment(shipments);

  if (!shipment) {
    return {
      stage: "BEFORE",
      friendlyStatus: "Tu pedido está en preparación",
      canCancel: true,
      carrier: null,
      trackingNumber: null,
    };
  }

  if (shipment.normalized_status === "DELIVERED") {
    return {
      stage: "AFTER",
      friendlyStatus: "Entregado",
      canCancel: false,
      carrier: shipment.carrier,
      trackingNumber: shipment.tracking_number,
    };
  }

  return {
    stage: "DURING",
    friendlyStatus: DURING_STATUS_COPY[shipment.normalized_status] ?? "En proceso de envío",
    canCancel: false,
    carrier: shipment.carrier,
    trackingNumber: shipment.tracking_number,
  };
}
