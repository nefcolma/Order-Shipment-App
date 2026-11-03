import { describe, it, expect } from "vitest";
import { buildCustomerOrderView } from "./customerOrderView";
import type { Shipment, NormalizedShipmentStatus } from "../db/types";

function makeShipment(overrides: Partial<Shipment> = {}): Shipment {
  return {
    id: "ship_1",
    order_id: "ord_1",
    shipping_batch_id: null,
    provider: "EASYPOST",
    provider_shipment_id: null,
    provider_tracker_id: "trk_1",
    carrier: "USPS",
    tracking_number: "1Z999",
    normalized_status: "IN_TRANSIT",
    provider_status: "in_transit",
    label_created_at: "2026-08-19T00:00:00.000Z",
    shipped_at: null,
    delivered_at: null,
    return_to_sender: 0,
    address_change_required: 0,
    address_change_acknowledged_at: null,
    address_change_acknowledged_by: null,
    provider_detail: null,
    sync_stale: 0,
    sync_flag: null,
    remarks: null,
    last_synced_at: null,
    created_at: "2026-08-19T00:00:00.000Z",
    updated_at: "2026-08-19T00:00:00.000Z",
    ...overrides,
  };
}

describe("buildCustomerOrderView", () => {
  it("is BEFORE with cancel allowed when no shipment exists yet (ON_HOLD/READY_TO_SHIP/BATCHED all share this)", () => {
    for (const order_status of ["ON_HOLD", "READY_TO_SHIP", "BATCHED"] as const) {
      const view = buildCustomerOrderView({ order_status }, []);
      expect(view.stage).toBe("BEFORE");
      expect(view.canCancel).toBe(true);
      expect(view.trackingNumber).toBeNull();
    }
  });

  it("is DURING with cancel blocked once any shipment row exists, regardless of order_status", () => {
    const view = buildCustomerOrderView({ order_status: "BATCHED" }, [makeShipment({ normalized_status: "IN_TRANSIT" })]);
    expect(view.stage).toBe("DURING");
    expect(view.canCancel).toBe(false);
    expect(view.carrier).toBe("USPS");
    expect(view.trackingNumber).toBe("1Z999");
  });

  it("is AFTER once the shipment is DELIVERED, with cancel blocked", () => {
    const view = buildCustomerOrderView({ order_status: "DELIVERED" }, [makeShipment({ normalized_status: "DELIVERED" })]);
    expect(view.stage).toBe("AFTER");
    expect(view.friendlyStatus).toBe("Delivered");
    expect(view.canCancel).toBe(false);
  });

  it("short-circuits to a canceled message regardless of any shipment data", () => {
    const view = buildCustomerOrderView({ order_status: "CANCELED" }, []);
    expect(view.friendlyStatus).toBe("Order canceled");
    expect(view.canCancel).toBe(false);
  });

  it("treats historical backfilled orders as AFTER with no cancel option", () => {
    const view = buildCustomerOrderView({ order_status: "HISTORICAL_UNRECONCILED" }, []);
    expect(view.stage).toBe("AFTER");
    expect(view.canCancel).toBe(false);
  });

  it("picks the most recently created shipment when more than one exists", () => {
    const older = makeShipment({ id: "old", created_at: "2026-08-01T00:00:00.000Z", normalized_status: "RETURN_TO_SENDER" });
    const newer = makeShipment({ id: "new", created_at: "2026-08-19T00:00:00.000Z", normalized_status: "IN_TRANSIT", tracking_number: "NEWTRACK" });
    const view = buildCustomerOrderView({ order_status: "BATCHED" }, [older, newer]);
    expect(view.trackingNumber).toBe("NEWTRACK");
    expect(view.stage).toBe("DURING");
  });

  it("has friendly (non-technical) copy for every non-delivered normalized status", () => {
    const statuses: NormalizedShipmentStatus[] = [
      "LABEL_CREATED",
      "PRE_TRANSIT",
      "IN_TRANSIT",
      "OUT_FOR_DELIVERY",
      "DELIVERY_EXCEPTION",
      "ADDRESS_CHANGE_REQUIRED",
      "RETURN_TO_SENDER",
      "UNKNOWN",
    ];
    for (const normalized_status of statuses) {
      const view = buildCustomerOrderView({ order_status: "LABEL_CREATED" }, [makeShipment({ normalized_status })]);
      expect(view.friendlyStatus.length).toBeGreaterThan(0);
      expect(view.stage).toBe("DURING");
    }
  });
});
