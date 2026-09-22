import { describe, it, expect } from "vitest";
import { groupOrdersForShipping } from "./shipmentGrouping";

function makeOrder(overrides: Partial<Parameters<typeof groupOrdersForShipping>[0][number]>) {
  return {
    shipping_recipient_source: "PURCHASER" as const,
    beneficiary_last_name: null,
    purchaser_name: null,
    shipping_recipient_name: "Jane Doe",
    primary_street_address: "1 Main St",
    city: "Springfield",
    state: "TX",
    zip: "75098",
    // Every existing test's two orders are meant to be "placed the same
    // day" unless a test says otherwise.
    sale_date: "2026-01-15",
    sale_entry_date: "2026-01-15",
    ...overrides,
  };
}

describe("groupOrdersForShipping (2026-09-14: address + order date only, no name involved)", () => {
  it("combines two different orders with the same address and same order date, regardless of name", () => {
    const dean = makeOrder({ purchaser_name: "Wibbert, Dean W", shipping_recipient_name: "Dean W Wibbert" });
    const jaclyn = makeOrder({ purchaser_name: "Wibbert, Jaclyn S", shipping_recipient_name: "Jaclyn S Wibbert" });
    const result = groupOrdersForShipping([dean, jaclyn]);
    expect(result.every((r) => r.isCombined)).toBe(true);
    expect(result.every((r) => r.groupSize === 2)).toBe(true);
  });

  it("combines two orders at the same address/date even with completely unrelated last names (explicit 2026-09-14 correction — a shared last name is no longer required, and never having one doesn't rule out a real combined shipment)", () => {
    const a = makeOrder({ purchaser_name: "Smith, Alice", shipping_recipient_name: "Alice Smith" });
    const b = makeOrder({ purchaser_name: "Jones, Bob", shipping_recipient_name: "Bob Jones" });
    const result = groupOrdersForShipping([a, b]);
    expect(result.every((r) => r.isCombined)).toBe(true);
    expect(result.every((r) => r.groupSize === 2)).toBe(true);
  });

  it("does NOT combine the same last name at different addresses (2026-09-14: a shared surname alone never implies a combined shipment — e.g. the same funeral-home staff member entering orders for different branches)", () => {
    const a = makeOrder({ purchaser_name: "Smith, Alice", city: "Springfield" });
    const b = makeOrder({ purchaser_name: "Smith, Bob", city: "Shelbyville" });
    const result = groupOrdersForShipping([a, b]);
    expect(result.every((r) => r.isCombined)).toBe(false);
  });

  it("treats a lone order as Individual", () => {
    const a = makeOrder({ purchaser_name: "Smith, Alice" });
    const result = groupOrdersForShipping([a]);
    expect(result[0]?.isCombined).toBe(false);
    expect(result[0]?.groupSize).toBe(1);
  });

  it("groups three+ orders sharing address and order date together, regardless of name", () => {
    const orders = [
      makeOrder({ purchaser_name: "Lee, One" }),
      makeOrder({ purchaser_name: "Chen, Two" }),
      makeOrder({ purchaser_name: "Ruiz, Three" }),
    ];
    const result = groupOrdersForShipping(orders);
    expect(result.every((r) => r.groupSize === 3 && r.isCombined)).toBe(true);
  });

  it("does NOT combine the same address and same last name when placed on different days", () => {
    const today = makeOrder({ purchaser_name: "Weaton, David", sale_date: "2026-09-07" });
    const tomorrow = makeOrder({ purchaser_name: "Weaton, David", sale_date: "2026-09-08" });
    const result = groupOrdersForShipping([today, tomorrow]);
    expect(result.every((r) => r.isCombined)).toBe(false);
    expect(result.every((r) => r.groupSize === 1)).toBe(true);
  });

  it("still combines the same address when placed the same day", () => {
    const a = makeOrder({ purchaser_name: "Weaton, David", sale_date: "2026-09-07" });
    const b = makeOrder({ purchaser_name: "Weaton, David", sale_date: "2026-09-07" });
    const result = groupOrdersForShipping([a, b]);
    expect(result.every((r) => r.isCombined)).toBe(true);
    expect(result.every((r) => r.groupSize === 2)).toBe(true);
  });

  it("falls back to sale_entry_date for the same-day check when sale_date is null", () => {
    const a = makeOrder({ purchaser_name: "Weaton, David", sale_date: null, sale_entry_date: "2026-09-07" });
    const b = makeOrder({ purchaser_name: "Weaton, David", sale_date: null, sale_entry_date: "2026-09-07" });
    const result = groupOrdersForShipping([a, b]);
    expect(result.every((r) => r.isCombined)).toBe(true);
  });

  it("real example: an urn order and a book order placed the same day to the same address are Combined", () => {
    const urn = makeOrder({ shipping_recipient_name: "Urn Item", sale_date: "2026-09-14", primary_street_address: "Calle Reforma #123" });
    const book = makeOrder({ shipping_recipient_name: "Book Item", sale_date: "2026-09-14", primary_street_address: "Calle Reforma #123" });
    const result = groupOrdersForShipping([urn, book]);
    expect(result.every((r) => r.isCombined)).toBe(true);
  });

  it("real example: the same two items are Individual when either the date or the address differs", () => {
    const urn = makeOrder({ shipping_recipient_name: "Urn Item", sale_date: "2026-09-14", primary_street_address: "Calle Reforma #123" });
    const bookLaterDate = makeOrder({ shipping_recipient_name: "Book Item", sale_date: "2026-09-15", primary_street_address: "Calle Reforma #123" });
    const bookDifferentAddress = makeOrder({ shipping_recipient_name: "Book Item", sale_date: "2026-09-14", primary_street_address: "Otra Calle #456" });
    expect(groupOrdersForShipping([urn, bookLaterDate]).every((r) => !r.isCombined)).toBe(true);
    expect(groupOrdersForShipping([urn, bookDifferentAddress]).every((r) => !r.isCombined)).toBe(true);
  });
});
