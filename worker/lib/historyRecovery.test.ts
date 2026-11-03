import { describe, expect, it } from "vitest";
import type { EasyPostTracker } from "./easypost";
import { pickOriginalTracker } from "./historyRecovery";

function tracker(over: Partial<EasyPostTracker> & { id: string }): EasyPostTracker {
  return {
    object: "Tracker",
    mode: "production",
    tracking_code: "1ZGH33160304704070",
    status: "unknown",
    status_detail: null,
    created_at: "2026-10-21T12:00:00Z",
    updated_at: "2026-10-21T12:00:00Z",
    signed_by: null,
    weight: null,
    est_delivery_date: null,
    shipment_id: null,
    carrier: "UPS",
    public_url: null,
    tracking_details: [],
    carrier_detail: null,
    ...over,
  } as EasyPostTracker;
}

const events = (n: number) => Array.from({ length: n }, (_, i) => ({ object: "TrackingDetail", message: "x", status: "in_transit", status_detail: null, datetime: `2026-02-0${i + 1}T00:00:00Z` }));

describe("pickOriginalTracker", () => {
  const empty = tracker({ id: "trk_new" });
  const original = tracker({ id: "trk_old", status: "delivered", created_at: "2026-01-30T13:06:00Z", shipment_id: "shp_1", tracking_details: events(5) });

  it("returns the tracker that has the history, not the empty one we created", () => {
    expect(pickOriginalTracker([empty, original], "trk_new")?.id).toBe("trk_old");
    expect(pickOriginalTracker([original, empty], null)?.id).toBe("trk_old");
  });

  it("returns null when every other tracker is empty / unknown", () => {
    expect(pickOriginalTracker([empty], "trk_new")).toBeNull();
    expect(pickOriginalTracker([empty, tracker({ id: "trk_other" })], "trk_new")).toBeNull();
    expect(pickOriginalTracker([], "trk_new")).toBeNull();
  });

  it("never picks the tracker the shipment already points at", () => {
    expect(pickOriginalTracker([original], "trk_old")).toBeNull();
  });

  it("accepts a non-unknown status even without events (e.g. pre_transit)", () => {
    expect(pickOriginalTracker([empty, tracker({ id: "trk_pre", status: "pre_transit" })], "trk_new")?.id).toBe("trk_pre");
  });

  it("prefers the tracker with more events, then the most recently updated", () => {
    const small = tracker({ id: "trk_small", status: "in_transit", tracking_details: events(2) });
    expect(pickOriginalTracker([small, original], null)?.id).toBe("trk_old");
    const a = tracker({ id: "trk_a", status: "delivered", tracking_details: events(3), updated_at: "2026-03-01T00:00:00Z" });
    const b = tracker({ id: "trk_b", status: "delivered", tracking_details: events(3), updated_at: "2026-04-01T00:00:00Z" });
    expect(pickOriginalTracker([a, b], null)?.id).toBe("trk_b");
  });
});
