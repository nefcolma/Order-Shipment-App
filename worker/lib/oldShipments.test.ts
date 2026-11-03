import { describe, expect, it } from "vitest";
import { OLD_SHIPMENT_DAYS, isOldShipment, oldShipmentCutoffIso } from "./oldShipments";

const NOW = new Date("2026-10-21T12:00:00.000Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000).toISOString();

describe("oldShipmentCutoffIso", () => {
  it("is exactly OLD_SHIPMENT_DAYS before now", () => {
    expect(OLD_SHIPMENT_DAYS).toBe(150);
    expect(oldShipmentCutoffIso(NOW)).toBe("2026-05-24T12:00:00.000Z");
  });
});

describe("isOldShipment", () => {
  it("is true for an UNKNOWN, tracker-registered shipment older than 150 days", () => {
    expect(isOldShipment({ normalized_status: "UNKNOWN", hasTracker: true, label_created_at: daysAgo(232) }, NOW)).toBe(true);
    expect(isOldShipment({ normalized_status: "UNKNOWN", hasTracker: 1, label_created_at: daysAgo(151) }, NOW)).toBe(true);
  });

  it("is false at or under 150 days", () => {
    expect(isOldShipment({ normalized_status: "UNKNOWN", hasTracker: true, label_created_at: daysAgo(150) }, NOW)).toBe(false);
    expect(isOldShipment({ normalized_status: "UNKNOWN", hasTracker: true, label_created_at: daysAgo(117) }, NOW)).toBe(false);
  });

  it("never applies to a shipment that has a real status, however old", () => {
    expect(isOldShipment({ normalized_status: "DELIVERED", hasTracker: true, label_created_at: daysAgo(300) }, NOW)).toBe(false);
    expect(isOldShipment({ normalized_status: "IN_TRANSIT", hasTracker: true, label_created_at: daysAgo(300) }, NOW)).toBe(false);
  });

  it("needs a registered tracker — a number nobody sent to EasyPost proves nothing about the carrier", () => {
    expect(isOldShipment({ normalized_status: "UNKNOWN", hasTracker: false, label_created_at: daysAgo(300) }, NOW)).toBe(false);
    expect(isOldShipment({ normalized_status: "UNKNOWN", hasTracker: 0, label_created_at: daysAgo(300) }, NOW)).toBe(false);
  });

  it("is false when the ship date is unknown", () => {
    expect(isOldShipment({ normalized_status: "UNKNOWN", hasTracker: true, label_created_at: null }, NOW)).toBe(false);
  });
});
