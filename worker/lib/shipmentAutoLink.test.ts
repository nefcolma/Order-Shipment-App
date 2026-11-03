import { describe, it, expect } from "vitest";
import { matchOrderForRecipient, classifySharedLabelOwner, sharedTrackingGroups, toBorrowedShipments } from "./shipmentAutoLink";
import type { Order, Shipment } from "../db/types";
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

  it("resolves a single-word surname vs a compound one at the same address only by the full name on the label", () => {
    const compound = makeOrder({ purchaser_name: "De Peri, Kathy", shipping_recipient_name: "Kathy De Peri" });
    const singleWord = makeOrder({ purchaser_name: "Peri, Someone", shipping_recipient_name: "Someone Peri" });
    // "KATHY DE PERI" ends with both "DE PERI" and, as a trailing-word
    // coincidence, "PERI" — surname + address alone can't pick one. Since
    // 2026-10-16 the full name on the label can: "Kathy De Peri" is exactly
    // one order's whole name, "Someone Peri" is not on the label.
    expect(matchOrderForRecipient([compound, singleWord], makeRecipient({ name: "KATHY DE PERI" }))).toBe(compound);
    // ...but a label that names neither person in full still refuses to guess.
    expect(matchOrderForRecipient([compound, singleWord], makeRecipient({ name: "R DE PERI" }))).toBeNull();
  });

  it("ignores a trailing generational suffix on the label name (Sr./Jr.)", () => {
    const order = makeOrder({ purchaser_name: "Nutt, Larry E, , Sr.", shipping_recipient_name: "Nutt, Larry E, , Sr.", beneficiary_last_name: "Nutt", shipping_recipient_source: "BENEFICIARY" });
    expect(matchOrderForRecipient([order], makeRecipient({ name: "LEGACY_LARRY E NUTT SR." }))).toBe(order);
    expect(matchOrderForRecipient([order], makeRecipient({ name: "Larry E Nutt, Jr" }))).toBe(order);
  });

  it("picks the one order whose FULL name is on the label when two orders share surname + address", () => {
    const dianne = makeOrder({ shipping_recipient_name: "Colley, Dianne Elizabeth", purchaser_name: "Colley, Dianne Elizabeth", beneficiary_last_name: "Colley", shipping_recipient_source: "BENEFICIARY" });
    const russell = makeOrder({ shipping_recipient_name: "Colley, Russell Paul, , Sr.", purchaser_name: "Colley, Russell Paul, , Sr.", beneficiary_last_name: "Colley", shipping_recipient_source: "BENEFICIARY" });
    const recipient = makeRecipient({ name: "LEGACY_DIANNE ELIZABETH COLLEY" });
    expect(matchOrderForRecipient([dianne, russell], recipient)).toBe(dianne);
    expect(matchOrderForRecipient([russell, dianne], recipient)).toBe(dianne);
  });

  it("still refuses to guess when the label name fits neither (or both) same-surname orders", () => {
    const a = makeOrder({ shipping_recipient_name: "Colley, Dianne", purchaser_name: "Colley, Dianne", beneficiary_last_name: "Colley", shipping_recipient_source: "BENEFICIARY" });
    const b = makeOrder({ shipping_recipient_name: "Colley, Russell", purchaser_name: "Colley, Russell", beneficiary_last_name: "Colley", shipping_recipient_source: "BENEFICIARY" });
    expect(matchOrderForRecipient([a, b], makeRecipient({ name: "Kathy Colley" }))).toBeNull();
    expect(matchOrderForRecipient([a, b], makeRecipient({ name: "Dianne Russell Colley" }))).toBeNull();
  });
});


// "Own label wins" (2026-10-26) — the real Mote / Slasor case: the CET file gave
// both orders "Apt 96", the app paired them, staff bought two separate labels.
describe("classifySharedLabelOwner", () => {
  const mote = { id: "o-mote", ...makeOrder({ purchaser_name: "Mote, Lynnette K", shipping_recipient_name: "Mote, Lynnette K", primary_street_address: "6701 Chester Ave Apt 96", city: "Jacksonville", state: "FL", zip: "32217" }) };
  const slasor = { id: "o-slasor", ...makeOrder({ purchaser_name: "Slasor, Phyllis A", shipping_recipient_name: "Slasor, Phyllis A", primary_street_address: "6701 Chester Ave Apt 96", city: "Jacksonville", state: "FL", zip: "32217" }) };
  const label = (name: string) => makeRecipient({ name, street1: "6701 CHESTER AVE APT 96", city: "JACKSONVILLE", state: "FL", zip: "32217-2261" });

  it("says the shared label belongs to the partner when it is addressed to the partner", () => {
    expect(classifySharedLabelOwner(mote, [slasor], label("LEGACY_PHYLLIS A SLASOR"))).toBe("PARTNER");
  });

  it("says the shared label is the order's own when it is addressed to the order", () => {
    expect(classifySharedLabelOwner(mote, [slasor], label("LEGACY_LYNNETTE K MOTE"))).toBe("THIS_ORDER");
  });

  it("never decides when the label is addressed to neither", () => {
    expect(classifySharedLabelOwner(mote, [slasor], label("Somebody Else"))).toBe("UNKNOWN");
  });

  it("never decides a couple with the same surname unless one full name is on the label", () => {
    const heidi = { id: "o-heidi", ...makeOrder({ purchaser_name: "Krause, Heidi", shipping_recipient_name: "Krause, Heidi", beneficiary_last_name: "Krause", shipping_recipient_source: "BENEFICIARY" as const }) };
    const herman = { id: "o-herman", ...makeOrder({ purchaser_name: "Krause, Herman Doyle", shipping_recipient_name: "Krause, Herman Doyle", beneficiary_last_name: "Krause", shipping_recipient_source: "BENEFICIARY" as const }) };
    expect(classifySharedLabelOwner(herman, [heidi], makeRecipient({ name: "LEGACY_HEIDI KRAUSE" }))).toBe("PARTNER");
    expect(classifySharedLabelOwner(heidi, [herman], makeRecipient({ name: "LEGACY_HEIDI KRAUSE" }))).toBe("THIS_ORDER");
    expect(classifySharedLabelOwner(heidi, [herman], makeRecipient({ name: "Krause" }))).toBe("UNKNOWN");
  });
});

describe("sharedTrackingGroups / toBorrowedShipments", () => {
  const ship = (id: string, orderId: string, tracking: string | null) => ({ id, order_id: orderId, tracking_number: tracking }) as unknown as Shipment;
  const order = (id: string, street = "1 Main St") => ({ id, ...makeOrder({ primary_street_address: street }) }) as unknown as Order;

  it("groups only tracking numbers shared by two or more DIFFERENT orders", () => {
    const groups = sharedTrackingGroups([
      ship("s1", "a", "T1"),
      ship("s2", "b", "T1"),
      ship("s3", "c", "T2"),
      ship("s4", "c", "T2"), // a re-send on the same order is not a pair
      ship("s5", "d", null),
    ]);
    expect(groups.map((g) => g.map((s) => s.id))).toEqual([["s1", "s2"]]);
  });

  it("makes every order of a shared group a candidate, each with the other as its partner", () => {
    const orders = new Map([["a", order("a")], ["b", order("b")]]);
    const result = toBorrowedShipments([[ship("s1", "a", "T1"), ship("s2", "b", "T1")]], orders);
    expect(result.map((r) => [r.order.id, r.shipment.id, r.partners.map((p) => p.id)])).toEqual([
      ["a", "s1", ["b"]],
      ["b", "s2", ["a"]],
    ]);
  });

  it("ignores a shared tracking number whose orders are at different addresses (bad data, not a pair)", () => {
    const orders = new Map([["a", order("a", "1 Main St")], ["b", order("b", "99 Other Rd")]]);
    expect(toBorrowedShipments([[ship("s1", "a", "T1"), ship("s2", "b", "T1")]], orders)).toEqual([]);
  });

  it("skips a group when one of its orders is gone (deleted)", () => {
    const orders = new Map([["a", order("a")]]);
    expect(toBorrowedShipments([[ship("s1", "a", "T1"), ship("s2", "b", "T1")]], orders)).toEqual([]);
  });
});
