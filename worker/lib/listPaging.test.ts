import { describe, expect, it } from "vitest";
import {
  compareRemovedCancelledKeys,
  decodeRemovedCancelledCursor,
  decodeShippedCursor,
  encodeRemovedCancelledCursor,
  encodeShippedCursor,
  pageAfterKey,
  parseRemovedCancelledPaging,
  parseShippedPaging,
  type RemovedCancelledKey,
} from "./listPaging";

const ID_A = "0a1b2c3d-1111-4222-8333-444455556666";
const ID_B = "0a1b2c3d-1111-4222-8333-444455557777";

describe("Shipped cursor", () => {
  it("round-trips the Processed Date and shipment id of the last row", () => {
    const raw = encodeShippedCursor({ label_created_at: "2026-10-15T12:00:00.000Z", shipmentId: ID_A });
    expect(raw).toBe(`2026-10-15T12:00:00.000Z|${ID_A}`);
    expect(decodeShippedCursor(raw)).toEqual({ at: "2026-10-15T12:00:00.000Z", id: ID_A });
  });

  it("represents a shipment without a Processed Date as `at: null` (those sort last)", () => {
    const raw = encodeShippedCursor({ label_created_at: null, shipmentId: ID_A });
    expect(raw).toBe(`|${ID_A}`);
    expect(decodeShippedCursor(raw)).toEqual({ at: null, id: ID_A });
  });

  it("refuses anything that is not a date (or nothing) followed by an id", () => {
    expect(decodeShippedCursor("")).toBeNull();
    expect(decodeShippedCursor("no-separator")).toBeNull();
    expect(decodeShippedCursor(`not a date|${ID_A}`)).toBeNull();
    expect(decodeShippedCursor("2026-10-15T12:00:00.000Z|bad id!")).toBeNull();
    expect(decodeShippedCursor("2026-10-15T12:00:00.000Z|")).toBeNull();
    expect(decodeShippedCursor("'; DROP TABLE shipments;--|x")).toBeNull();
  });
});

describe("parseShippedPaging", () => {
  it("defaults to the first page of 200", () => {
    expect(parseShippedPaging({})).toEqual({ limit: 200, cursor: null });
  });

  it("takes a limit (used to reload as many rows as are on screen) and caps it at 1000", () => {
    expect(parseShippedPaging({ limit: "350" })).toEqual({ limit: 350, cursor: null });
    expect(parseShippedPaging({ limit: "5000" })).toEqual({ limit: 1000, cursor: null });
  });

  it("rejects a limit that is not a positive whole number", () => {
    for (const limit of ["0", "-3", "abc", "2.5"]) {
      expect(parseShippedPaging({ limit })).toEqual({ error: "limit must be a positive whole number." });
    }
  });

  it("parses a cursor and rejects a bad one", () => {
    expect(parseShippedPaging({ cursor: `2026-10-15T12:00:00.000Z|${ID_A}` })).toEqual({
      limit: 200,
      cursor: { at: "2026-10-15T12:00:00.000Z", id: ID_A },
    });
    expect(parseShippedPaging({ cursor: "garbage" })).toEqual({ error: "cursor is not valid." });
  });
});

describe("Removed/Cancelled cursor", () => {
  const key: RemovedCancelledKey = { rank: 1, at: "2026-09-02T09:15:00.000Z", id: ID_A };

  it("round-trips the source rank, event time and id", () => {
    const raw = encodeRemovedCancelledCursor(key);
    expect(raw).toBe(`1|2026-09-02T09:15:00.000Z|${ID_A}`);
    expect(decodeRemovedCancelledCursor(raw)).toEqual(key);
  });

  it("refuses a malformed cursor or a source that does not exist", () => {
    expect(decodeRemovedCancelledCursor("")).toBeNull();
    expect(decodeRemovedCancelledCursor(`3|2026-09-02T09:15:00.000Z|${ID_A}`)).toBeNull();
    expect(decodeRemovedCancelledCursor(`x|2026-09-02T09:15:00.000Z|${ID_A}`)).toBeNull();
    expect(decodeRemovedCancelledCursor(`1|nope|${ID_A}`)).toBeNull();
    expect(decodeRemovedCancelledCursor(`1|2026-09-02T09:15:00.000Z|bad id`)).toBeNull();
    expect(parseRemovedCancelledPaging({ cursor: "garbage" })).toEqual({ error: "cursor is not valid." });
  });
});

describe("compareRemovedCancelledKeys", () => {
  const k = (rank: number, at: string, id: string): RemovedCancelledKey => ({ rank, at, id });

  it("lists the sources one after the other, newest event first inside each, id as the tie-break", () => {
    const keys = [
      k(2, "2026-10-01T00:00:00.000Z", "b"),
      k(0, "2026-01-01T00:00:00.000Z", "a"),
      k(0, "2026-03-01T00:00:00.000Z", "z"),
      k(1, "2026-02-01T00:00:00.000Z", "m"),
      k(0, "2026-03-01T00:00:00.000Z", "c"),
    ];
    expect([...keys].sort(compareRemovedCancelledKeys).map((x) => `${x.rank}:${x.at.slice(0, 7)}:${x.id}`)).toEqual([
      "0:2026-03:c",
      "0:2026-03:z",
      "0:2026-01:a",
      "1:2026-02:m",
      "2:2026-10:b",
    ]);
  });
});

describe("pageAfterKey", () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ n: i, key: { rank: 0, at: `2026-01-0${7 - i}T00:00:00.000Z`, id: `id-${i}` } as RemovedCancelledKey }));
  const keyOf = (it: { key: RemovedCancelledKey }) => it.key;

  it("returns the first page and says there is more", () => {
    const { page, hasMore } = pageAfterKey(items, keyOf, null, 3);
    expect(page.map((p) => p.n)).toEqual([0, 1, 2]);
    expect(hasMore).toBe(true);
  });

  it("continues strictly after the cursor and finishes with hasMore = false", () => {
    const second = pageAfterKey(items, keyOf, items[2]!.key, 3);
    expect(second.page.map((p) => p.n)).toEqual([3, 4, 5]);
    expect(second.hasMore).toBe(true);
    const third = pageAfterKey(items, keyOf, items[5]!.key, 3);
    expect(third.page.map((p) => p.n)).toEqual([6]);
    expect(third.hasMore).toBe(false);
  });

  it("an exact multiple of the page size does not claim a further page", () => {
    const { page, hasMore } = pageAfterKey(items.slice(0, 6), keyOf, items[2]!.key, 3);
    expect(page.map((p) => p.n)).toEqual([3, 4, 5]);
    expect(hasMore).toBe(false);
  });

  it("still finds the rest when the row the cursor points at has disappeared", () => {
    const withoutRowTwo = items.filter((p) => p.n !== 2);
    const { page } = pageAfterKey(withoutRowTwo, keyOf, items[2]!.key, 3);
    expect(page.map((p) => p.n)).toEqual([3, 4, 5]);
  });

  it("an empty list is an empty last page", () => {
    expect(pageAfterKey([], keyOf, null, 3)).toEqual({ page: [], hasMore: false });
  });
});
