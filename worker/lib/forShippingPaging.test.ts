import { describe, expect, it } from "vitest";
import {
  FOR_SHIPPING_MAX_PAGE_SIZE,
  FOR_SHIPPING_PAGE_SIZE,
  decodeForShippingCursor,
  encodeForShippingCursor,
  parseForShippingPaging,
} from "./forShippingPaging";

const ID = "9b4c89c4-ff39-4c46-96d3-bdaf77bf0c05";
const AT = "2026-11-05T06:00:00.000Z";

describe("For Shipping cursor", () => {
  it("round-trips the date and id of the last row", () => {
    const cursor = encodeForShippingCursor({ eligible_ship_at: AT, id: ID });
    expect(decodeForShippingCursor(cursor)).toEqual({ at: AT, id: ID });
  });

  it("accepts the far-future placeholder used for orders waiting on a hold rule", () => {
    const at = "9999-12-31T23:59:59.000Z";
    expect(decodeForShippingCursor(`${at}|${ID}`)).toEqual({ at, id: ID });
  });

  it("refuses anything that is not a date followed by an id", () => {
    expect(decodeForShippingCursor("")).toBeNull();
    expect(decodeForShippingCursor("garbage")).toBeNull();
    expect(decodeForShippingCursor(`|${ID}`)).toBeNull();
    expect(decodeForShippingCursor(`${AT}|`)).toBeNull();
    expect(decodeForShippingCursor(`${AT}|x y`)).toBeNull();
    expect(decodeForShippingCursor(`'; DROP TABLE orders;--|${ID}`)).toBeNull();
  });
});

describe("parseForShippingPaging", () => {
  it("defaults to the first page of 200", () => {
    expect(parseForShippingPaging({})).toEqual({ limit: FOR_SHIPPING_PAGE_SIZE, cursor: null });
  });

  it("takes a limit (used to reload as many rows as are on screen) and caps it", () => {
    expect(parseForShippingPaging({ limit: "619" })).toEqual({ limit: 619, cursor: null });
    expect(parseForShippingPaging({ limit: "99999" })).toEqual({ limit: FOR_SHIPPING_MAX_PAGE_SIZE, cursor: null });
  });

  it("rejects a limit that is not a positive whole number", () => {
    for (const limit of ["0", "-5", "2.5", "abc"]) {
      expect(parseForShippingPaging({ limit })).toHaveProperty("error");
    }
  });

  it("parses a cursor and rejects a bad one", () => {
    const cursor = encodeForShippingCursor({ eligible_ship_at: AT, id: ID });
    expect(parseForShippingPaging({ cursor })).toEqual({ limit: FOR_SHIPPING_PAGE_SIZE, cursor: { at: AT, id: ID } });
    expect(parseForShippingPaging({ cursor: "nope" })).toHaveProperty("error");
  });
});
