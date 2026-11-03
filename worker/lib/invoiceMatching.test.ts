import { describe, it, expect } from "vitest";
import { parseContractNumberFromLineName, matchInvoiceByLineItems, suggestInvoiceMatchByAmount, extractContractNumbers, type CandidateOrder } from "./invoiceMatching";

function makeOrder(overrides: Partial<CandidateOrder>): CandidateOrder {
  return {
    id: "order-1",
    contract_number: "8500000152225",
    category: "SMART",
    shipping_recipient_source: "PURCHASER",
    beneficiary_last_name: null,
    purchaser_name: "Doe, Jane",
    shipping_recipient_name: "Jane Doe",
    ...overrides,
  };
}

describe("parseContractNumberFromLineName", () => {
  it("parses the real Odoo line-item convention", () => {
    expect(parseContractNumberFromLineName("8500000152225 - 08/28/2026\n")).toBe("8500000152225");
  });

  it("returns null for a generic name/address description (the real Combined-invoice case)", () => {
    expect(parseContractNumberFromLineName("Smart USA URN\nValley Hills Funeral Home & Crematory\n2600 Business Lane\nYakima, WA, US")).toBeNull();
  });

  it("returns null for a fee line", () => {
    expect(parseContractNumberFromLineName("Handling Fee - Smarts")).toBeNull();
  });
});

describe("matchInvoiceByLineItems", () => {
  it("confirms a clean single match against a known local order", () => {
    const order = makeOrder({ id: "order-1", contract_number: "8500000152225" });
    const byContract = new Map([["8500000152225", order]]);
    const result = matchInvoiceByLineItems(["8500000152225 - 08/28/2026\n", "Handling Fee - Smarts", "Shipping Fee"], byContract);
    expect(result).toEqual({ contractNumber: "8500000152225", orderId: "order-1", matchConfidence: "CONFIRMED" });
  });

  it("parses the number but stays UNMATCHED when no local order carries it (old/deleted order)", () => {
    const result = matchInvoiceByLineItems(["8500000152225 - 08/28/2026\n"], new Map());
    expect(result).toEqual({ contractNumber: "8500000152225", orderId: null, matchConfidence: "UNMATCHED" });
  });

  it("refuses to guess when a Combined invoice's lines carry no parseable number at all", () => {
    const lines = Array(5).fill("Smart USA URN\nValley Hills Funeral Home & Crematory\n2600 Business Lane\nYakima, WA, US");
    const result = matchInvoiceByLineItems([...lines, "Handling Fee - Smarts", "Shipping Fee"], new Map());
    expect(result.matchConfidence).toBe("UNMATCHED");
  });

  it("refuses to guess when lines disagree on more than one distinct number", () => {
    const byContract = new Map([
      ["8500000152225", makeOrder({ id: "order-1", contract_number: "8500000152225" })],
      ["8500000152226", makeOrder({ id: "order-2", contract_number: "8500000152226" })],
    ]);
    const result = matchInvoiceByLineItems(["8500000152225 - 08/28/2026\n", "8500000152226 - 08/28/2026\n"], byContract);
    expect(result.matchConfidence).toBe("UNMATCHED");
  });
});

describe("suggestInvoiceMatchByAmount", () => {
  const prices = { SMART: 45.15, LEGACY: 54.41 };

  it("suggests the single unambiguous candidate whose price and name match", () => {
    const candidates = [makeOrder({ id: "order-1", contract_number: "8500000152225", purchaser_name: "Sullivan, Tom" })];
    const result = suggestInvoiceMatchByAmount({ amountTotal: 45.15, partnerName: "Farley-Sullivan Funeral Homes, Tom Sullivan" }, candidates, prices);
    expect(result).toEqual({ contractNumber: "8500000152225", orderId: "order-1", matchConfidence: "SUGGESTED" });
  });

  it("stays UNMATCHED when two candidates share the same price and both match the name", () => {
    const candidates = [
      makeOrder({ id: "order-1", contract_number: "8500000152225", purchaser_name: "Sullivan, Tom" }),
      makeOrder({ id: "order-2", contract_number: "8500000152226", purchaser_name: "Sullivan, Mary" }),
    ];
    // Both share the surname "Sullivan", so a partner name containing it is
    // genuinely ambiguous between the two — must not guess.
    const result = suggestInvoiceMatchByAmount({ amountTotal: 45.15, partnerName: "Sullivan Family" }, candidates, prices);
    expect(result.matchConfidence).toBe("UNMATCHED");
  });

  it("stays UNMATCHED for a real multi-order Combined invoice rather than picking one member of the group", () => {
    // 5 x $45.15 = $225.75 — a real combined-invoice shape (see the actual
    // production example this was modeled on). No single order_id can
    // represent this, so it must not guess any one of the five.
    const candidates = [makeOrder({ id: "order-1", purchaser_name: "Smith, John" })];
    const result = suggestInvoiceMatchByAmount({ amountTotal: 225.75, partnerName: "Valley Hills Funeral Home" }, candidates, prices);
    expect(result.matchConfidence).toBe("UNMATCHED");
  });

  it("stays UNMATCHED when the partner name doesn't match any candidate", () => {
    const candidates = [makeOrder({ id: "order-1", purchaser_name: "Doe, Jane" })];
    const result = suggestInvoiceMatchByAmount({ amountTotal: 45.15, partnerName: "Someone Else Entirely" }, candidates, prices);
    expect(result.matchConfidence).toBe("UNMATCHED");
  });

  it("stays UNMATCHED when there is no partner name to compare against", () => {
    const candidates = [makeOrder({ id: "order-1" })];
    const result = suggestInvoiceMatchByAmount({ amountTotal: 45.15, partnerName: null }, candidates, prices);
    expect(result.matchConfidence).toBe("UNMATCHED");
  });
});

describe("extractContractNumbers", () => {
  it("collects every order a weekly invoice bills, once each", () => {
    const lines = [
      "837130003641 - 10/15/2026",
      "837130003641 - 10/15/2026",
      "837130003641 - 10/15/2026",
      "8371000155559 - 10/12/2026\n",
      "Shipping Fee",
      "Combined Shipments Discount",
    ];
    expect(extractContractNumbers(lines).sort()).toEqual(["8371000155559", "837130003641"]);
  });

  it("finds the number on the second line of a handling-fee line", () => {
    expect(extractContractNumbers(["Handling Fee - Smarts\n8371000155559 - 10/12/2026"])).toEqual(["8371000155559"]);
  });

  it("ignores lines without a date and numbers that are too short or part of a longer number", () => {
    expect(extractContractNumbers(["8371000155559 - Address Correction Fee", "12345 - 10/12/2026", "99999999999999999 - 10/12/2026"])).toEqual([]);
  });

  it("returns nothing for an invoice with no order lines", () => {
    expect(extractContractNumbers(["Shipping Fee", ""])).toEqual([]);
  });
});
