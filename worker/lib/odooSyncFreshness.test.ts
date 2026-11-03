import { describe, expect, it } from "vitest";
import { odooSyncCooldown, odooSyncCooldownMessage } from "./odooSyncFreshness";

describe("odooSyncCooldown", () => {
  const now = new Date("2026-10-23T17:00:00.000Z");

  it("allows a check when there is none on record or the last one is 5+ minutes old", () => {
    expect(odooSyncCooldown(null, 5, now)).toBeNull();
    expect(odooSyncCooldown("garbage", 5, now)).toBeNull();
    expect(odooSyncCooldown("2026-10-23T16:55:00.000Z", 5, now)).toBeNull(); // exactly 5 min
    expect(odooSyncCooldown("2026-10-23T16:30:00.000Z", 5, now)).toBeNull();
  });

  it("reports how old the last check is and how long to wait", () => {
    expect(odooSyncCooldown("2026-10-23T16:58:00.000Z", 5, now)).toEqual({ ageSeconds: 120, remainingSeconds: 180 });
    expect(odooSyncCooldown("2026-10-23T16:59:59.000Z", 5, now)).toEqual({ ageSeconds: 1, remainingSeconds: 299 });
  });

  it("never reports a zero wait, and a timestamp in the future counts as 'just now'", () => {
    expect(odooSyncCooldown("2026-10-23T16:55:00.500Z", 5, now)?.remainingSeconds).toBe(1);
    expect(odooSyncCooldown("2026-10-23T17:00:10.000Z", 5, now)).toEqual({ ageSeconds: 0, remainingSeconds: 300 });
  });
});

describe("odooSyncCooldownMessage", () => {
  it("says how long ago and how long to wait, in plain English", () => {
    expect(odooSyncCooldownMessage({ ageSeconds: 20, remainingSeconds: 280 })).toBe(
      "Odoo was just checked (less than a minute ago). Please wait at least 5 more minutes before checking again.",
    );
    expect(odooSyncCooldownMessage({ ageSeconds: 90, remainingSeconds: 210 })).toBe(
      "Odoo was just checked (1 minute ago). Please wait at least 4 more minutes before checking again.",
    );
    expect(odooSyncCooldownMessage({ ageSeconds: 240, remainingSeconds: 60 })).toBe(
      "Odoo was just checked (4 minutes ago). Please wait at least 1 more minute before checking again.",
    );
    expect(odooSyncCooldownMessage({ ageSeconds: 299, remainingSeconds: 1 })).toContain("at least 1 more minute ");
  });
});
