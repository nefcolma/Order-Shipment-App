import { describe, it, expect } from "vitest";
import { groupOrdersForShipping, findSiblingsInSameChunk, sameDayShipments, MAX_COMBINED_GROUP_SIZE } from "./shipmentGrouping";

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
    const a = makeOrder({ purchaser_name: "Smith, Alice", primary_street_address: "1 Main St" });
    const b = makeOrder({ purchaser_name: "Smith, Bob", primary_street_address: "9 Oak Ave" });
    const result = groupOrdersForShipping([a, b]);
    expect(result.every((r) => r.isCombined)).toBe(false);
  });

  it("treats a lone order as Individual", () => {
    const a = makeOrder({ purchaser_name: "Smith, Alice" });
    const result = groupOrdersForShipping([a]);
    expect(result[0]?.isCombined).toBe(false);
    expect(result[0]?.groupSize).toBe(1);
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

describe("groupOrdersForShipping (2026-10-05: combined shipments are PAIRS — MAX_COMBINED_GROUP_SIZE is 2)", () => {
  it("is 2", () => {
    expect(MAX_COMBINED_GROUP_SIZE).toBe(2);
  });

  it("real case: 3 orders at the same address/date → only 2 ship Combined as a pair, the 3rd ships Individual (it has no shipping partner)", () => {
    const orders = [
      makeOrder({ shipping_recipient_name: "Joseph Sir" }),
      makeOrder({ shipping_recipient_name: "Christopher Ames" }),
      makeOrder({ shipping_recipient_name: "Rebecca Ames" }),
    ];
    const result = groupOrdersForShipping(orders);
    const combined = result.filter((r) => r.isCombined);
    const individual = result.filter((r) => !r.isCombined);
    expect(combined).toHaveLength(2);
    expect(combined.every((r) => r.groupSize === 2)).toBe(true);
    expect(individual).toHaveLength(1);
    expect(individual[0]?.groupSize).toBe(1);
  });

  it("4 orders at the same address/date → two pairs, all four ship Combined (nobody is left alone)", () => {
    const orders = Array.from({ length: 4 }, (_, i) => makeOrder({ purchaser_name: `Person ${i}` }));
    const result = groupOrdersForShipping(orders);
    expect(result.every((r) => r.isCombined && r.groupSize === 2)).toBe(true);
    // Two distinct physical packages even though every order shares the
    // same address+date — their groupKeys must differ.
    expect(new Set(result.map((r) => r.groupKey)).size).toBe(2);
  });

  it("5 orders → two pairs + 1 Individual (still 4 Combined + 1 Individual, matching the user's original 2026-09-30 example)", () => {
    const orders = Array.from({ length: 5 }, (_, i) => makeOrder({ purchaser_name: `Person ${i}` }));
    const result = groupOrdersForShipping(orders);
    expect(result.filter((r) => r.isCombined)).toHaveLength(4);
    expect(result.filter((r) => !r.isCombined)).toHaveLength(1);
  });

  it("7 orders → three pairs + 1 Individual", () => {
    const orders = Array.from({ length: 7 }, (_, i) => makeOrder({ purchaser_name: `Person ${i}` }));
    const result = groupOrdersForShipping(orders);
    const combined = result.filter((r) => r.isCombined);
    expect(combined).toHaveLength(6);
    expect(combined.every((r) => r.groupSize === 2)).toBe(true);
    expect(new Set(combined.map((r) => r.groupKey)).size).toBe(3);
    expect(result.filter((r) => !r.isCombined)).toHaveLength(1);
  });

  it("exactly 2 orders keep the plain address+date groupKey (no '#N' suffix) — unchanged for the simple pair case", () => {
    const result = groupOrdersForShipping([makeOrder({ purchaser_name: "A" }), makeOrder({ purchaser_name: "B" })]);
    expect(result.every((r) => r.isCombined && r.groupSize === 2)).toBe(true);
    expect(new Set(result.map((r) => r.groupKey)).size).toBe(1);
    expect(result[0]?.groupKey).not.toMatch(/#/);
  });

  it("pair membership follows (state, shipping_recipient_name), not array/insertion order — same tie-break the real generated report's own rows use (fetchBatchEligibleOrders), so the Shipped tab's re-grouping can never disagree with what was actually printed", () => {
    // Deliberately passed in reverse-alphabetical order — the function
    // must still pair A+B and leave C alone, regardless of the order they
    // were given in.
    const names = ["C Recipient", "B Recipient", "A Recipient"];
    const orders = names.map((n) => makeOrder({ shipping_recipient_name: n }));
    const result = groupOrdersForShipping(orders);
    expect(result.find((r) => !r.isCombined)!.order.shipping_recipient_name).toBe("C Recipient");
    const combinedNames = result.filter((r) => r.isCombined).map((r) => r.order.shipping_recipient_name).sort();
    expect(combinedNames).toEqual(["A Recipient", "B Recipient"]);
  });

  it("user's own example (2026-10-05): two orders at the same address pair up; a third at a DIFFERENT address ships Individual — same-address orders are never split", () => {
    const charlie = makeOrder({ shipping_recipient_name: "Charlie Simon", primary_street_address: "1 Main St" });
    const john = makeOrder({ shipping_recipient_name: "John Miles", primary_street_address: "1 Main St" });
    const leslie = makeOrder({ shipping_recipient_name: "Leslie Anne", primary_street_address: "9 Other Rd" });
    const result = groupOrdersForShipping([leslie, charlie, john]);
    const byName = (n: string) => result.find((r) => r.order.shipping_recipient_name === n)!;
    expect(byName("Charlie Simon").isCombined).toBe(true);
    expect(byName("John Miles").isCombined).toBe(true);
    expect(byName("Charlie Simon").groupKey).toBe(byName("John Miles").groupKey);
    expect(byName("Leslie Anne").isCombined).toBe(false);
    expect(byName("Leslie Anne").groupKey).not.toBe(byName("Charlie Simon").groupKey);
  });

  it("the alphabetical tie-break only applies INSIDE one address — an other-address order that sorts between two same-address orders never breaks their pair", () => {
    // "Diana Lopez" sorts alphabetically between "Charlie Simon" and "John Miles",
    // but lives at a different address, so it must stay out of their pair.
    const charlie = makeOrder({ shipping_recipient_name: "Charlie Simon", primary_street_address: "1 Main St" });
    const diana = makeOrder({ shipping_recipient_name: "Diana Lopez", primary_street_address: "9 Other Rd" });
    const john = makeOrder({ shipping_recipient_name: "John Miles", primary_street_address: "1 Main St" });
    for (const input of [[charlie, diana, john], [john, diana, charlie], [diana, john, charlie]]) {
      const result = groupOrdersForShipping(input);
      const byName = (n: string) => result.find((r) => r.order.shipping_recipient_name === n)!;
      expect(byName("Charlie Simon").isCombined && byName("John Miles").isCombined).toBe(true);
      expect(byName("Charlie Simon").groupKey).toBe(byName("John Miles").groupKey);
      expect(byName("Diana Lopez").isCombined).toBe(false);
    }
  });

  it("several addresses at once: each address pairs only within itself (2 + 2 + 1 → two pairs and one Individual, no cross-address pairing)", () => {
    const orders = [
      makeOrder({ shipping_recipient_name: "A One", primary_street_address: "1 Main St" }),
      makeOrder({ shipping_recipient_name: "B Two", primary_street_address: "2 Oak St" }),
      makeOrder({ shipping_recipient_name: "C Three", primary_street_address: "1 Main St" }),
      makeOrder({ shipping_recipient_name: "D Four", primary_street_address: "2 Oak St" }),
      makeOrder({ shipping_recipient_name: "E Five", primary_street_address: "3 Elm St" }),
    ];
    const result = groupOrdersForShipping(orders);
    const pairs = new Map<string, string[]>();
    for (const r of result.filter((x) => x.isCombined)) {
      pairs.set(r.groupKey, [...(pairs.get(r.groupKey) ?? []), r.order.primary_street_address ?? ""]);
    }
    expect(pairs.size).toBe(2);
    for (const addresses of pairs.values()) {
      expect(addresses).toHaveLength(2);
      expect(new Set(addresses).size).toBe(1);
    }
    expect(result.filter((r) => !r.isCombined).map((r) => r.order.shipping_recipient_name)).toEqual(["E Five"]);
  });

  it("an unrelated address's own group is unaffected by another address's odd leftover", () => {
    const three = Array.from({ length: 3 }, (_, i) => makeOrder({ purchaser_name: `Person ${i}`, primary_street_address: "1 Main St" }));
    const other = [makeOrder({ purchaser_name: "Other One", primary_street_address: "2 Oak St" }), makeOrder({ purchaser_name: "Other Two", primary_street_address: "2 Oak St" })];
    const result = groupOrdersForShipping([...three, ...other]);
    const otherResults = result.filter((r) => r.order.primary_street_address === "2 Oak St");
    expect(otherResults.every((r) => r.isCombined && r.groupSize === 2)).toBe(true);
  });
});

// id is deliberately NOT alphabetical with name below (id "z" for the
// alphabetically-first recipient) — proves chunk assignment follows the
// (state, shipping_recipient_name) sort groupOrdersForShipping uses
// internally, not insertion/id order, matching the same order the real
// generated report's own rows use (fetchBatchEligibleOrders).
function makeOrderWithId(id: string, shippingRecipientName: string, overrides: Partial<Parameters<typeof makeOrder>[0]> = {}) {
  return { ...makeOrder({ shipping_recipient_name: shippingRecipientName, ...overrides }), id };
}

describe("findSiblingsInSameChunk (2026-10-05: pairs; feeds combined-tracking-number sync)", () => {
  it("returns the single partner of an order in a simple 2-order group", () => {
    const a = makeOrderWithId("z1", "A Recipient");
    const b = makeOrderWithId("z2", "B Recipient");
    expect(findSiblingsInSameChunk(a, [b]).map((s) => s.id)).toEqual(["z2"]);
    expect(findSiblingsInSameChunk(b, [a]).map((s) => s.id)).toEqual(["z1"]);
  });

  it("with 3 orders at one address/date, an order's siblings are only its pair partner — never the third order, which has no partner", () => {
    // Sorted by name: A+B are the pair, C is the leftover Individual.
    const a = makeOrderWithId("id-for-a", "A Recipient");
    const b = makeOrderWithId("id-for-b", "B Recipient");
    const c = makeOrderWithId("id-for-c", "C Recipient");

    expect(findSiblingsInSameChunk(a, [b, c]).map((s) => s.id)).toEqual(["id-for-b"]);
    expect(findSiblingsInSameChunk(b, [a, c]).map((s) => s.id)).toEqual(["id-for-a"]);
    expect(findSiblingsInSameChunk(c, [a, b])).toEqual([]);
  });

  it("with 4 orders, each order's sibling is only the other member of its own pair", () => {
    const a = makeOrderWithId("id-for-a", "A Recipient");
    const b = makeOrderWithId("id-for-b", "B Recipient");
    const c = makeOrderWithId("id-for-c", "C Recipient");
    const d = makeOrderWithId("id-for-d", "D Recipient");

    expect(findSiblingsInSameChunk(a, [b, c, d]).map((s) => s.id)).toEqual(["id-for-b"]);
    expect(findSiblingsInSameChunk(c, [a, b, d]).map((s) => s.id)).toEqual(["id-for-d"]);
  });

  it("returns [] for an order with no real siblings at its address/date", () => {
    const a = makeOrderWithId("a", "A Recipient");
    const unrelated = makeOrderWithId("z", "Z Recipient", { primary_street_address: "Different St" });
    expect(findSiblingsInSameChunk(a, [unrelated])).toEqual([]);
  });
});

describe("sameDayShipments", () => {
  const original = { id: "orig", label_created_at: "2026-09-29T08:48:01.073Z" };
  const resend = { id: "resend", label_created_at: "2026-10-06T12:00:00.000Z" };

  it("keeps only the sibling's shipment from the same Central day", () => {
    expect(sameDayShipments({ label_created_at: "2026-10-06T14:30:00.000Z" }, [original, resend])).toEqual([resend]);
  });

  it("never touches the sibling's original shipment when a re-send is edited", () => {
    expect(sameDayShipments({ label_created_at: "2026-10-06T12:00:00.000Z" }, [original])).toEqual([]);
  });

  it("treats two instants on the same Central evening as the same day", () => {
    // 23:30Z and 00:10Z next UTC day are 6:30pm and 7:10pm Central — one day.
    const a = { id: "a", label_created_at: "2026-10-06T23:30:00.000Z" };
    expect(sameDayShipments({ label_created_at: "2026-10-07T00:10:00.000Z" }, [a])).toEqual([a]);
  });

  it("can't compare an undated shipment, so it keeps the old behaviour", () => {
    const undated = { id: "u", label_created_at: null };
    expect(sameDayShipments({ label_created_at: "2026-10-06T12:00:00.000Z" }, [undated])).toEqual([undated]);
    expect(sameDayShipments({ label_created_at: null }, [original, resend])).toEqual([original, resend]);
  });
});

describe("normalizeAddress — the same house written two ways (2026-11-23)", () => {
  it("combines the same street + ZIP even when one order names a neighborhood instead of the city (real case 8502000156986/987)", () => {
    const jessie = makeOrder({ primary_street_address: "4469 Wawona St", city: "Glassell", state: "CA", zip: "90065", sale_date: "2026-10-30" });
    const lourdes = makeOrder({ primary_street_address: "4469 Wawona St", city: "Los Angeles", state: "CA", zip: "90065", sale_date: "2026-10-30" });
    expect(groupOrdersForShipping([jessie, lourdes]).every((r) => r.isCombined)).toBe(true);
  });

  it("ignores periods and commas in the street (P.O. Box 222 = PO Box 222)", () => {
    const a = makeOrder({ primary_street_address: "P.O. Box 222", zip: "95601" });
    const b = makeOrder({ primary_street_address: "PO Box 222", zip: "95601" });
    expect(groupOrdersForShipping([a, b]).every((r) => r.isCombined)).toBe(true);
  });

  it("still separates the same street in different ZIP codes", () => {
    const a = makeOrder({ primary_street_address: "611 W Birch St", zip: "98584" });
    const b = makeOrder({ primary_street_address: "611 W Birch St", zip: "98501" });
    expect(groupOrdersForShipping([a, b]).every((r) => r.isCombined)).toBe(false);
  });

  it("uses the city when a ZIP is missing, so different towns stay apart", () => {
    const a = makeOrder({ primary_street_address: "1 Main St", city: "Springfield", zip: null });
    const b = makeOrder({ primary_street_address: "1 Main St", city: "Shelbyville", zip: null });
    expect(groupOrdersForShipping([a, b]).every((r) => r.isCombined)).toBe(false);
    const c = makeOrder({ primary_street_address: "1 Main St.", city: "Springfield", zip: null });
    expect(groupOrdersForShipping([a, c]).every((r) => r.isCombined)).toBe(true);
  });
});
