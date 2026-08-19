import { describe, it, expect } from "vitest";
import { zonedMidnightToUtc, dateKeyInZone, CENTRAL_TZ } from "./centralTime";

// US DST 2026: starts Sun 2026-03-08 (2am local CST->CDT), ends Sun
// 2026-11-01 (2am local CDT->CST). Midnight local on the transition day
// itself is always BEFORE the 2am switchover, so it still uses the
// pre-transition offset in both cases.

describe("zonedMidnightToUtc (America/Chicago)", () => {
  it("uses CST (UTC-6) in winter", () => {
    expect(zonedMidnightToUtc("2026-01-15", CENTRAL_TZ).toISOString()).toBe("2026-01-15T06:00:00.000Z");
  });

  it("uses CDT (UTC-5) in summer", () => {
    expect(zonedMidnightToUtc("2026-07-15", CENTRAL_TZ).toISOString()).toBe("2026-07-15T05:00:00.000Z");
  });

  it("uses the pre-transition CST offset on the spring-forward day itself", () => {
    expect(zonedMidnightToUtc("2026-03-08", CENTRAL_TZ).toISOString()).toBe("2026-03-08T06:00:00.000Z");
  });

  it("uses the pre-transition CDT offset on the fall-back day itself", () => {
    expect(zonedMidnightToUtc("2026-11-01", CENTRAL_TZ).toISOString()).toBe("2026-11-01T05:00:00.000Z");
  });

  it("round-trips through dateKeyInZone", () => {
    for (const key of ["2026-01-15", "2026-03-08", "2026-07-15", "2026-11-01", "2026-12-31"]) {
      expect(dateKeyInZone(zonedMidnightToUtc(key, CENTRAL_TZ), CENTRAL_TZ)).toBe(key);
    }
  });
});
