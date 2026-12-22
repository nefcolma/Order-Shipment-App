import { describe, expect, it } from "vitest";
import { buildSmartMonthlyReport, shipDay, urnCount, type CountRow } from "./smartMonthly";

describe("urnCount", () => {
  it.each([
    [null, 1],
    ["1 URN", 1],
    ["2 URNS", 2],
    ["2 URNS + 2 BOOKS", 2],
    ["2 URNS + 1BOOK", 2],
    ["2 NELSON URNS", 2],
    ["Damage replacement 1 legacy urn", 1],
    ["1 BOOK", 0],
    ["2 BOOKS - 399940796122", 0],
    ["1 BOOK - Hold on urn shipment, book shipped on 2/9/2026", 0],
    ["Deliver urn Guidebook cards second week of December", 1],
    ["Do not ship urn. Please do ship cards and guide book", 0],
    ["Please do not ship the urn but send Smart Cards and Guide book", 0],
    ["For dispute", 1],
  ])("%s -> %i", (remarks, expected) => {
    expect(urnCount(remarks)).toBe(expected);
  });
});

describe("shipDay", () => {
  it("uses the Central calendar day", () => {
    expect(shipDay("2027-01-01T03:00:00.000Z")).toBe("2026-12-31");
  });
  it("keeps the written date for a bare date stored as 00:00 UTC", () => {
    expect(shipDay("2026-02-01T00:00:00.000Z")).toBe("2026-02-01");
  });
});

describe("buildSmartMonthlyReport", () => {
  const row = (month: string, urns: number, extra: Partial<CountRow> = {}): CountRow => ({
    month,
    state: "CA",
    category: "SMART",
    grouping: "INDIVIDUAL",
    urns,
    urnPrice: 45.15,
    ...extra,
  });
  const report = buildSmartMonthlyReport(
    2026,
    [
      row("2026-01", 60, { category: "LEGACY", grouping: "COMBINED" }),
      row("2026-03", 50, { urnPrice: 46.15 }),
      row("2026-04", 90, { state: "AL" }),
      row("2026-07", 10),
      row("2025-12", 999),
      row("2026-07", 0, { state: "NY" }),
    ],
    100,
    "2026-08-15",
  );

  it("adds up quarters against the threshold and knows which are closed", () => {
    expect(report.quarters.map(({ quarter, total, overUnder, status }) => ({ quarter, total, overUnder, status }))).toEqual([
      { quarter: 1, total: 110, overUnder: 10, status: "CLOSED" },
      { quarter: 2, total: 90, overUnder: -10, status: "CLOSED" },
      { quarter: 3, total: 10, overUnder: -90, status: "IN_PROGRESS" },
      { quarter: 4, total: 0, overUnder: -100, status: "NOT_STARTED" },
    ]);
  });
  it("pays 16% of what the urns were billed at, and nothing below the threshold", () => {
    // Q1: 60 × 45.15 + 50 × 46.15 = 5,016.50
    expect(report.quarters[0]).toMatchObject({ prices: [45.15, 46.15], urnSales: 5016.5, rebateIfReached: 802.64, rebate: 802.64 });
    expect(report.quarters[1]).toMatchObject({ urnSales: 4063.5, rebateIfReached: 650.16, rebate: 0 });
    expect(report.quarters[2]).toMatchObject({ rebateIfReached: 72.24, rebate: 0 });
    expect(report.quarters[3]).toMatchObject({ prices: [], urnSales: 0, rebate: 0 });
    expect(report.rebateTotal).toBe(802.64);
  });
  it("pays from the moment the threshold is exactly met", () => {
    const met = buildSmartMonthlyReport(2026, [row("2026-07", 100)], 100, "2026-08-15");
    expect(met.quarters[2]).toMatchObject({ overUnder: 0, status: "IN_PROGRESS", rebate: 722.4 });
  });
  it("splits by category and grouping, ignoring other years", () => {
    expect(report.months[0]).toMatchObject({ total: 60, combined: 60, individual: 0, legacyCombined: 60, smartCombined: 0 });
    expect(report.months[2]).toMatchObject({ total: 50, individual: 50, smartIndividual: 50 });
    expect(report.total).toBe(210);
  });
  it("lists every state that has urns, and only those, matching the monthly total", () => {
    expect(report.states.map((s) => [s.state, s.total])).toEqual([["AL", 90], ["CA", 120]]);
  });
});
