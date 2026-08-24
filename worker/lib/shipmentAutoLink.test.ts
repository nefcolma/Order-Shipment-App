import { describe, it, expect } from "vitest";
import { matchOrderForRecipient } from "./shipmentAutoLink";
import type { EasyPostAddress } from "./easypost";

function makeOrder(overrides: Partial<Parameters<typeof matchOrderForRecipient>[0][number]>) {
  return {
    shipping_recipient_source: "PURCHASER" as const,
    beneficiary_last_name: null,
    purchaser_name: "Doe, Jane",
    shipping_recipient_name: "Jane Doe",
    primary_street_address: "1 Main St",
    city: "Springfield",
    state: "TX",
    zip: "75098",
    ...overrides,
  };
}

function makeRecipient(overrides: Partial<EasyPostAddress> = {}): EasyPostAddress {
  return {
    name: "Jane Doe",
    street1: "1 Main St",
    street2: null,
    city: "Springfield",
    state: "TX",
    zip: "75098",
    ...overrides,
  };
}

describe("matchOrderForRecipient", () => {
  it("matches a single candidate on last name + normalized address", () => {
    const order = makeOrder({});
    const other = makeOrder({ purchaser_name: "Smith, Bob", shipping_recipient_name: "Bob Smith", city: "Shelbyville" });
    const result = matchOrderForRecipient([order, other], makeRecipient());
    expect(result).toBe(order);
  });

  it("is tolerant of case and address formatting differences", () => {
    const order = makeOrder({});
    const result = matchOrderForRecipient([order], makeRecipient({ name: "JANE DOE", street1: "1   main   st" }));
    expect(result).toBe(order);
  });

  it("returns null when no candidate matches", () => {
    const other = makeOrder({ purchaser_name: "Smith, Bob", shipping_recipient_name: "Bob Smith" });
    const result = matchOrderForRecipient([other], makeRecipient());
    expect(result).toBeNull();
  });

  it("returns null (never guesses) when the same name+address matches more than one candidate", () => {
    const a = makeOrder({ purchaser_name: "Doe, Jane A" });
    const b = makeOrder({ purchaser_name: "Doe, Jane B" });
    const result = matchOrderForRecipient([a, b], makeRecipient());
    expect(result).toBeNull();
  });

  it("does NOT match on address alone when the last name differs", () => {
    const order = makeOrder({ purchaser_name: "Smith, Alice", shipping_recipient_name: "Alice Smith" });
    const result = matchOrderForRecipient([order], makeRecipient({ name: "Bob Jones" }));
    expect(result).toBeNull();
  });

  it("returns null when the recipient address is missing required fields (e.g. a bare Tracker with no shipment)", () => {
    const order = makeOrder({});
    const result = matchOrderForRecipient([order], makeRecipient({ street1: null }));
    expect(result).toBeNull();
  });

  it("uses beneficiary_last_name when the recipient source is BENEFICIARY", () => {
    const order = makeOrder({
      shipping_recipient_source: "BENEFICIARY",
      beneficiary_last_name: "Correia",
      purchaser_name: "Someone Else, Purchaser",
    });
    const result = matchOrderForRecipient([order], makeRecipient({ name: "First Correia" }));
    expect(result).toBe(order);
  });

  // Regression: found via live testing against a real EasyPost account —
  // a plain "First Middle Last" label name has no delimiter marking where
  // a multi-word surname starts, so a naive "take the last token" heuristic
  // extracted "Peri" instead of "De Peri" and missed the match entirely.
  it("matches a compound/multi-word surname", () => {
    const order = makeOrder({ purchaser_name: "De Peri, Kathy", shipping_recipient_name: "Kathy De Peri" });
    const result = matchOrderForRecipient([order], makeRecipient({ name: "KATHY DE PERI" }));
    expect(result).toBe(order);
  });

  it("does not false-positive-match a single-word surname against an unrelated compound one at the same address", () => {
    const compound = makeOrder({ purchaser_name: "De Peri, Kathy", shipping_recipient_name: "Kathy De Peri" });
    const singleWord = makeOrder({ purchaser_name: "Peri, Someone", shipping_recipient_name: "Someone Peri" });
    // Ambiguous on purpose: "KATHY DE PERI" ends with both "DE PERI" and,
    // as a trailing-word coincidence, "PERI" — refuses to guess rather
    // than picking one.
    const result = matchOrderForRecipient([compound, singleWord], makeRecipient({ name: "KATHY DE PERI" }));
    expect(result).toBeNull();
  });
});
