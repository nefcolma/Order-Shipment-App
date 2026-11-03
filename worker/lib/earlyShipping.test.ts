import { describe, expect, it } from "vitest";
import { daysShippedEarly } from "./earlyShipping";

describe("daysShippedEarly", () => {
  // Central midnight on 2026-10-21 (CDT, UTC-5) is 05:00Z.
  it("is 1 when the Expected Ship Date is tomorrow", () => {
    expect(daysShippedEarly("2026-10-21T05:00:00.000Z", "2026-10-20")).toBe(1);
  });

  it("is 0 when due today", () => {
    expect(daysShippedEarly("2026-10-20T05:00:00.000Z", "2026-10-20")).toBe(0);
  });

  it("is 0 when overdue", () => {
    expect(daysShippedEarly("2026-10-01T05:00:00.000Z", "2026-10-20")).toBe(0);
  });

  it("counts several days", () => {
    expect(daysShippedEarly("2026-10-23T05:00:00.000Z", "2026-10-20")).toBe(3);
  });

  it("is 0 for a missing or invalid date", () => {
    expect(daysShippedEarly(null, "2026-10-20")).toBe(0);
    expect(daysShippedEarly("not a date", "2026-10-20")).toBe(0);
  });

  it("uses the Central calendar day, not the UTC one", () => {
    // 2026-10-21T03:00Z is still 10/20 10pm in Central → due today, not early.
    expect(daysShippedEarly("2026-10-21T03:00:00.000Z", "2026-10-20")).toBe(0);
  });
});
