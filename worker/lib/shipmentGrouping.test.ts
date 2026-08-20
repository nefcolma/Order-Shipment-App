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
    ...overrides,
  };
}

describe("groupOrdersForShipping", () => {
  it("combines two different orders with the same last name and address", () => {
    const dean = makeOrder({ purchaser_name: "Wibbert, Dean W", shipping_recipient_name: "Dean W Wibbert" });
    const jaclyn = makeOrder({ purchaser_name: "Wibbert, Jaclyn S", shipping_recipient_name: "Jaclyn S Wibbert" });
    const result = groupOrdersForShipping([dean, jaclyn]);
    expect(result.every((r) => r.isCombined)).toBe(true);
    expect(result.every((r) => r.groupSize === 2)).toBe(true);
  });

  it("does NOT combine different last names at the same address (address alone isn't enough)", () => {
    const a = makeOrder({ purchaser_name: "Smith, Alice", shipping_recipient_name: "Alice Smith" });
    const b = makeOrder({ purchaser_name: "Jones, Bob", shipping_recipient_name: "Bob Jones" });
    const result = groupOrdersForShipping([a, b]);
    expect(result.every((r) => r.isCombined)).toBe(false);
    expect(result.every((r) => r.groupSize === 1)).toBe(true);
  });

  it("does NOT combine the same last name at different addresses", () => {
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

  it("groups three+ orders sharing name and address together", () => {
    const orders = [
      makeOrder({ purchaser_name: "Lee, One" }),
      makeOrder({ purchaser_name: "Lee, Two" }),
      makeOrder({ purchaser_name: "Lee, Three" }),
    ];
    const result = groupOrdersForShipping(orders);
    expect(result.every((r) => r.groupSize === 3 && r.isCombined)).toBe(true);
  });

  it("extracts last name from beneficiary_last_name when recipient source is BENEFICIARY", () => {
    const a = makeOrder({
      shipping_recipient_source: "BENEFICIARY",
      beneficiary_last_name: "Correia",
      purchaser_name: "Someone Else, Purchaser", // should be ignored in favor of beneficiary_last_name
    });
    const b = makeOrder({
      shipping_recipient_source: "BENEFICIARY",
      beneficiary_last_name: "Correia",
      purchaser_name: "Different Purchaser, Name",
    });
    const result = groupOrdersForShipping([a, b]);
    expect(result.every((r) => r.isCombined)).toBe(true);
  });
});
