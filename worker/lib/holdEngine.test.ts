import { describe, it, expect } from "vitest";
import {
  calculateReleaseDate,
  nextBusinessDay,
  previousBusinessDay,
  computeHoldOutcome,
  eligibleShipAtInstant,
  resolveHoldStartDateKey,
  PENDING_HOLD_RULE_ELIGIBLE_SHIP_AT,
} from "./holdEngine";
import { isBusinessDay, isFederalHoliday } from "./holidays";

// Reference facts used below, independently cross-checked against two
// different known anchor dates (2000-01-01 = Saturday, 2024-01-01 = Monday):
//   2026-01-01 = Thursday
//   2026-06-01 = Monday
//   2026-06-19 = Friday (Juneteenth, no observed-shift)
//   2026-07-04 = Saturday -> observed Friday 2026-07-03
//   2022-01-01 = Saturday -> New Year's Day observed Friday 2021-12-31
//   2022-12-25 = Sunday   -> Christmas observed Monday 2022-12-26

describe("holidays", () => {
  it("treats Mon-Fri non-holiday dates as business days", () => {
    expect(isBusinessDay("2026-06-02")).toBe(true); // Tuesday
    expect(isBusinessDay("2026-06-06")).toBe(false); // Saturday
    expect(isBusinessDay("2026-06-07")).toBe(false); // Sunday
  });

  it("shifts a Saturday holiday to the preceding Friday", () => {
    expect(isFederalHoliday("2026-07-04")).toBe(true); // actual date, still "the holiday"
    expect(isFederalHoliday("2026-07-03")).toBe(true); // observed date
    expect(isBusinessDay("2026-07-03")).toBe(false);
  });

  it("shifts a Sunday holiday to the following Monday (2022 Christmas)", () => {
    expect(isFederalHoliday("2022-12-25")).toBe(true);
    expect(isFederalHoliday("2022-12-26")).toBe(true);
    expect(isBusinessDay("2022-12-26")).toBe(false);
  });

  it("handles New Year's Day observed on Dec 31 of the prior year (cross-year case)", () => {
    // 2022-01-01 is a Saturday, so New Year's Day 2022 is observed 2021-12-31.
    expect(isFederalHoliday("2021-12-31")).toBe(true);
    expect(isBusinessDay("2021-12-31")).toBe(false);
    // 2022-01-01 itself is just an ordinary Saturday for business-day purposes.
    expect(isBusinessDay("2022-01-01")).toBe(false);
  });

  it("computes Juneteenth correctly (added as a federal holiday in 2021)", () => {
    expect(isFederalHoliday("2026-06-19")).toBe(true);
  });
});

describe("calculateReleaseDate", () => {
  it("returns the start (Order) date unchanged for a zero-day hold state", () => {
    expect(calculateReleaseDate("2026-06-01", 0)).toBe("2026-06-01");
  });

  it("never goes negative for a zero/negative hold (defensive)", () => {
    expect(calculateReleaseDate("2026-06-01", -1)).toBe("2026-06-01");
  });

  it("computes a 13-day hold (WA) as plain calendar days", () => {
    // 2026-06-01 is a Monday. Calendar days now — weekends are counted, not
    // skipped (2026-09-02 change), so this is simply Jun 1 + 13.
    expect(calculateReleaseDate("2026-06-01", 13)).toBe("2026-06-14");
  });

  it("computes a 23-day hold (CA/FL/NV) as plain calendar days, counting weekends and holidays", () => {
    // Jun 1 + 23 = Jun 24. Under the old business-day rule this was
    // 2026-07-06 — the ~10-day difference that prompted the change.
    expect(calculateReleaseDate("2026-06-01", 23)).toBe("2026-06-24");
  });

  it("counts a holiday as an ordinary day rather than skipping it", () => {
    // Thu 2026-07-02 + 1 = Fri 07-03, the observed July 4th holiday. The
    // business-day rule used to push this all the way to Mon 07-06.
    expect(calculateReleaseDate("2026-07-02", 1)).toBe("2026-07-03");
  });

  it("can land on a weekend", () => {
    // Fri 2026-06-05 + 1 = Sat 06-06. Deliberate: the hold is the legal
    // wait, not a promise that someone is in the warehouse that day.
    expect(calculateReleaseDate("2026-06-05", 1)).toBe("2026-06-06");
  });

  it("handles the start date falling on a weekend", () => {
    // 2026-06-06 is a Saturday; day zero has never needed to be a working day.
    expect(calculateReleaseDate("2026-06-06", 1)).toBe("2026-06-07"); // Sun
  });

  it("counts correctly across a Feb 29 leap day", () => {
    // 2028 is a leap year, so Feb 24 + 3 lands on the 27th, not the 29th.
    expect(calculateReleaseDate("2028-02-24", 3)).toBe("2028-02-27");
  });

  it("counts correctly across a year boundary, New Year's Day included as an ordinary day", () => {
    // Dec 29 + 3 = Jan 1. The business-day rule skipped the holiday and
    // landed on Jan 2.
    expect(calculateReleaseDate("2025-12-29", 3)).toBe("2026-01-01");
  });
});

describe("resolveHoldStartDateKey (2026-09-10: hold counts from Order Date, not Sale Entry)", () => {
  it("uses Sale Date when present", () => {
    expect(resolveHoldStartDateKey({ sale_date: "2026-09-04", sale_entry_date: "2026-09-08" })).toBe("2026-09-04");
  });

  it("falls back to Sale Entry only when Sale Date is null", () => {
    expect(resolveHoldStartDateKey({ sale_date: null, sale_entry_date: "2026-09-08" })).toBe("2026-09-08");
  });

  it("two orders keyed in on the same day but placed on different days get different release dates", () => {
    // The real WA bug: both had sale_entry_date 2026-09-08 and so both
    // landed on 09-21 under the old rule; from the Order Date they diverge.
    const held4th = resolveHoldStartDateKey({ sale_date: "2026-09-04", sale_entry_date: "2026-09-08" });
    const held7th = resolveHoldStartDateKey({ sale_date: "2026-09-07", sale_entry_date: "2026-09-08" });
    expect(calculateReleaseDate(held4th, 13)).toBe("2026-09-17");
    expect(calculateReleaseDate(held7th, 13)).toBe("2026-09-20");
  });
});

describe("nextBusinessDay / previousBusinessDay (admin ±1 override boundaries)", () => {
  it("steps over a weekend", () => {
    expect(nextBusinessDay("2026-06-05")).toBe("2026-06-08"); // Fri -> Mon
    expect(previousBusinessDay("2026-06-08")).toBe("2026-06-05"); // Mon -> Fri
  });

  it("steps over a holiday-adjacent weekend (3 consecutive non-business days)", () => {
    expect(nextBusinessDay("2026-07-02")).toBe("2026-07-06"); // Thu -> Mon, skipping observed July 4th + weekend
    expect(previousBusinessDay("2026-07-06")).toBe("2026-07-02");
  });
});

// Extracted 2026-09-08 from worker/routes/imports.ts's inline per-row hold
// branch so the manual "Add Order" endpoint can share it — these 4 cases
// cover the exact same branches the CET import always exercised, now
// pinned down independently of any real upload.
describe("computeHoldOutcome (shared by CET import and manual Add Order)", () => {
  const nowIso = "2026-09-08T12:00:00.000Z";

  it("HISTORICAL_BACKFILL never computes a real hold — always HISTORICAL_UNRECONCILED, holdDays 0", () => {
    const outcome = computeHoldOutcome({
      importMode: "HISTORICAL_BACKFILL",
      hasActiveRule: true, // irrelevant for this branch — checked first
      rule: { id: "rule_1", nominal_business_days: 23 },
      state: "CA",
      holdStartDateKey: "2026-01-01",
      nowIso,
    });
    expect(outcome).toEqual({
      holdDays: 0,
      eligibleShipAt: eligibleShipAtInstant("2026-01-01", 0).toISOString(),
      orderStatus: "HISTORICAL_UNRECONCILED",
      queueEnteredAt: null,
      pendingHoldRuleState: null,
    });
  });

  it("no active rule for the state — parked ON_HOLD with the far-future placeholder, never auto-releasable", () => {
    const outcome = computeHoldOutcome({
      importMode: "OPERATIONAL",
      hasActiveRule: false,
      rule: null,
      state: "GA",
      holdStartDateKey: "2026-01-01",
      nowIso,
    });
    expect(outcome).toEqual({
      holdDays: 0,
      eligibleShipAt: PENDING_HOLD_RULE_ELIGIBLE_SHIP_AT,
      orderStatus: "ON_HOLD",
      queueEnteredAt: null,
      pendingHoldRuleState: "GA",
    });
  });

  it("a real rule with holdDays 0 goes straight to READY_TO_SHIP, queueEnteredAt set to now", () => {
    const outcome = computeHoldOutcome({
      importMode: "OPERATIONAL",
      hasActiveRule: true,
      rule: { id: "rule_1", nominal_business_days: 0 },
      state: "TX",
      holdStartDateKey: "2026-01-01",
      nowIso,
    });
    expect(outcome.holdDays).toBe(0);
    expect(outcome.orderStatus).toBe("READY_TO_SHIP");
    expect(outcome.queueEnteredAt).toBe(nowIso);
    expect(outcome.pendingHoldRuleState).toBeNull();
  });

  it("a real rule with holdDays > 0 is ON_HOLD, no queueEnteredAt", () => {
    const outcome = computeHoldOutcome({
      importMode: "OPERATIONAL",
      hasActiveRule: true,
      rule: { id: "rule_1", nominal_business_days: 23 },
      state: "CA",
      holdStartDateKey: "2026-01-01",
      nowIso,
    });
    expect(outcome.holdDays).toBe(23);
    expect(outcome.orderStatus).toBe("ON_HOLD");
    expect(outcome.queueEnteredAt).toBeNull();
    expect(outcome.pendingHoldRuleState).toBeNull();
    expect(outcome.eligibleShipAt).toBe(eligibleShipAtInstant("2026-01-01", 23).toISOString());
  });
});
