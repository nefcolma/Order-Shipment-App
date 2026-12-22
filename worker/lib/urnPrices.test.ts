import { describe, expect, it } from "vitest";
import { priceLookup, urnPriceByDay } from "./urnPrices";

const line = (text: string, unitPrice: number, quantity = 1) => ({ text, unitPrice, quantity });

describe("urnPriceByDay", () => {
  it("takes the price most urns of a ship day were billed at", () => {
    const prices = urnPriceByDay([
      line("8477000000001 - 11/30/2026", 45.15),
      line("8477000000002 - 12/01/2026\nPO Box 93, Black Diamond, WA 98010", 46.15),
      line("8477000000003 - 12/01/2026", 46.15),
      line("8477000000004 - 12/01/2026", 46.16),
      line("8477000000005 - 12/1/2026", 0, 5),
    ]);
    expect([...prices]).toEqual([["2026-11-30", 45.15], ["2026-12-01", 46.15]]);
  });
  it("ignores lines without an order label and date", () => {
    expect(urnPriceByDay([line("2 Smart Urns", 45.15), line("8477000000001", 45.15)]).size).toBe(0);
  });
});

describe("priceLookup", () => {
  const priceOn = priceLookup([
    { ship_day: "2026-12-01", price: 46.15 },
    { ship_day: "2026-01-01", price: 45.15 },
  ]);
  it("uses the price of the ship day, not the latest one", () => {
    expect(priceOn("2026-11-30")).toBe(45.15);
    expect(priceOn("2026-12-01")).toBe(46.15);
  });
  it("carries the last billed price to days not billed yet", () => {
    expect(priceOn("2027-01-04")).toBe(46.15);
  });
});
