import { describe, it, expect } from "vitest";
import { calculateReleaseDate, nextBusinessDay, previousBusinessDay } from "./holdEngine";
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
  it("returns the Sale Entry date unchanged for a zero-day hold state", () => {
    expect(calculateReleaseDate("2026-06-01", 0)).toBe("2026-06-01");
  });

  it("never goes negative for a zero/negative hold (defensive)", () => {
    expect(calculateReleaseDate("2026-06-01", -1)).toBe("2026-06-01");
  });

  it("computes a 13 business-day hold (WA) with no holidays in range", () => {
    // 2026-06-01 is a Monday; no federal holiday falls before 2026-06-18.
    expect(calculateReleaseDate("2026-06-01", 13)).toBe("2026-06-18");
  });

  it("computes a 23 business-day hold (CA/FL/NV) spanning Juneteenth, a weekend-adjacent July 4th observance, and multiple weekends", () => {
    expect(calculateReleaseDate("2026-06-01", 23)).toBe("2026-07-06");
  });

  it("skips a holiday immediately followed by a weekend (3 consecutive non-business days)", () => {
    // Thu 2026-07-02 -> Fri 07-03 (observed July 4th, holiday) -> Sat -> Sun -> Mon 07-06
    expect(calculateReleaseDate("2026-07-02", 1)).toBe("2026-07-06");
  });

  it("handles Sale Entry falling on a weekend", () => {
    // 2026-06-06 is a Saturday; day zero doesn't need to be a business day itself.
    expect(calculateReleaseDate("2026-06-06", 1)).toBe("2026-06-08"); // Mon
  });

  it("handles Sale Entry falling on a holiday", () => {
    // 2026-06-19 (Fri) is Juneteenth; counting starts the next business day.
    expect(calculateReleaseDate("2026-06-19", 1)).toBe("2026-06-22"); // Mon
  });

  it("counts correctly across a Feb 29 leap day", () => {
    // 2028 is a leap year; 2028-02-24 is a Thursday.
    expect(calculateReleaseDate("2028-02-24", 3)).toBe("2028-02-29");
  });

  it("counts correctly across a year boundary, including New Year's Day", () => {
    // 2025-12-29 is a Monday. Dec30(1) Dec31(2) Jan1-holiday(skip) Jan2(3).
    expect(calculateReleaseDate("2025-12-29", 3)).toBe("2026-01-02");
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
