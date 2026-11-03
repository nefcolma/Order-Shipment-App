import { describe, expect, it } from "vitest";
import { auditEntityLabel, describeAuditChanges, formatAuditValue, parseAuditJson } from "./auditDetails";

const previous = JSON.stringify({ orderNumber: "810230003809", state: "OR", primary_street_address: "6701 Chester Ave Apt 96", city: "Portland", zip: "97201" });
const next = JSON.stringify({
  orderNumber: "810230003809",
  state: "OR",
  primary_street_address: "6701 Chester Ave Apt 43",
  city: "Portland",
  zip: "97201",
  changedFields: ["primary_street_address"],
});

describe("describeAuditChanges", () => {
  it("lists only what differs, as before → after", () => {
    expect(describeAuditChanges(previous, next)).toEqual([
      { field: "primary_street_address", before: "6701 Chester Ave Apt 96", after: "6701 Chester Ave Apt 43" },
    ]);
  });

  it("shows every recorded value when there is no 'before' on record", () => {
    expect(describeAuditChanges(null, JSON.stringify({ special_comments: "ship book first", n: 2 }))).toEqual([
      { field: "special_comments", before: null, after: "ship book first" },
      { field: "n", before: null, after: "2" },
    ]);
  });

  it("shows a value that was removed", () => {
    expect(describeAuditChanges(JSON.stringify({ zip: "97201" }), JSON.stringify({}))).toEqual([{ field: "zip", before: "97201", after: null }]);
  });

  it("returns nothing for empty or unreadable values", () => {
    expect(describeAuditChanges(null, null)).toEqual([]);
    expect(describeAuditChanges("not json", "[1,2]")).toEqual([]);
  });
});

describe("formatAuditValue / parseAuditJson", () => {
  it("formats values readably", () => {
    expect(formatAuditValue(null)).toBe("(empty)");
    expect(formatAuditValue("")).toBe("(empty)");
    expect(formatAuditValue(5)).toBe("5");
    expect(formatAuditValue({ a: 1 })).toBe('{"a":1}');
  });

  it("only accepts a JSON object", () => {
    expect(parseAuditJson('{"a":1}')).toEqual({ a: 1 });
    expect(parseAuditJson("[1]")).toBeNull();
    expect(parseAuditJson("nope")).toBeNull();
    expect(parseAuditJson(null)).toBeNull();
  });
});

describe("auditEntityLabel", () => {
  it("names an order by its number", () => {
    expect(auditEntityLabel({ entity_id: "b987233a-3de7-44ab-a1a6-e9a951654fd2", new_values: next })).toBe("Order 810230003809");
    expect(auditEntityLabel({ entity_id: "x", previous_values: previous, new_values: null })).toBe("Order 810230003809");
  });

  it("falls back to the start of the id", () => {
    expect(auditEntityLabel({ entity_id: "b987233a-3de7-44ab-a1a6-e9a951654fd2", new_values: "{}" })).toBe("b987233a…");
    expect(auditEntityLabel({ entity_id: null })).toBe("—");
  });
});
