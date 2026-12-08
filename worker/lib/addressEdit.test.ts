import { describe, expect, it } from "vitest";
import { ADDRESS_MAX_REASON, ADDRESS_MAX_STREET, validateAddressEdit } from "./addressEdit";

const current = { primary_street_address: "6701 Chester Ave Apt 96", city: "Portland", state: "OR", zip: "97201", primary_phone_raw: "503-555-0100" };
const edit = (over: Record<string, unknown> = {}) => ({
  primary_street_address: "6701 Chester Ave Apt 96",
  city: "Portland",
  zip: "97201",
  reason: "Apartment number was wrong in the CET file.",
  ...over,
});

describe("validateAddressEdit", () => {
  it("reports only the fields that changed", () => {
    const r = validateAddressEdit(edit({ primary_street_address: "6701 Chester Ave Apt 43" }), current);
    expect(r).toMatchObject({ ok: true, changedFields: ["primary_street_address"], changes: { primary_street_address: "6701 Chester Ave Apt 43" } });
    if (r.ok) {
      expect(r.changes).not.toHaveProperty("city");
      expect(r.next).toEqual({ primary_street_address: "6701 Chester Ave Apt 43", city: "Portland", state: "OR", zip: "97201", primary_phone_raw: "503-555-0100" });
    }
  });

  it("can change all three at once", () => {
    const r = validateAddressEdit(edit({ primary_street_address: "1 Main St", city: "Salem", zip: "97301" }), current);
    expect(r).toMatchObject({ ok: true, changedFields: ["primary_street_address", "city", "zip"] });
  });

  it("refuses an edit that changes nothing", () => {
    const r = validateAddressEdit(edit(), current);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(/same as the ones already on file/);
  });

  it("ignores spacing differences, so a re-typed identical address is not a change", () => {
    expect(validateAddressEdit(edit({ primary_street_address: "  6701   Chester Ave   Apt 96 ", city: " Portland " }), current).ok).toBe(false);
  });

  it("treats a change of letter case as a change (the stored text is what gets printed on labels)", () => {
    const r = validateAddressEdit(edit({ city: "PORTLAND" }), current);
    expect(r).toMatchObject({ ok: true, changedFields: ["city"] });
  });

  it("requires street, city, ZIP and a reason", () => {
    expect(validateAddressEdit(edit({ primary_street_address: "  " }), current)).toMatchObject({ ok: false, message: expect.stringMatching(/Address 1/) });
    expect(validateAddressEdit(edit({ city: "" }), current)).toMatchObject({ ok: false, message: expect.stringMatching(/City/) });
    expect(validateAddressEdit(edit({ zip: "" }), current)).toMatchObject({ ok: false, message: expect.stringMatching(/ZIP/) });
    expect(validateAddressEdit(edit({ reason: "" }), current)).toMatchObject({ ok: false, message: expect.stringMatching(/reason/) });
    expect(validateAddressEdit(edit({ reason: "ok" }), current)).toMatchObject({ ok: false, message: expect.stringMatching(/reason/) });
  });

  it("rejects anything that is not text", () => {
    expect(validateAddressEdit({ primary_street_address: 123, city: null, zip: undefined, reason: {} }, current).ok).toBe(false);
  });

  it("accepts a 5-digit ZIP, ZIP+4, and a 9-digit ZIP without the hyphen (stored with it)", () => {
    expect(validateAddressEdit(edit({ zip: "97202" }), current)).toMatchObject({ ok: true, changes: { zip: "97202" } });
    expect(validateAddressEdit(edit({ zip: "97202-1234" }), current)).toMatchObject({ ok: true, changes: { zip: "97202-1234" } });
    expect(validateAddressEdit(edit({ zip: "972021234" }), current)).toMatchObject({ ok: true, changes: { zip: "97202-1234" } });
  });

  it("rejects malformed ZIPs", () => {
    for (const zip of ["9720", "ABCDE", "97201-12", "972012", "97201 1234"]) {
      expect(validateAddressEdit(edit({ zip }), current)).toMatchObject({ ok: false, message: expect.stringMatching(/not a valid ZIP/) });
    }
  });

  it("keeps a leading zero in the ZIP", () => {
    expect(validateAddressEdit(edit({ zip: "01234" }), current)).toMatchObject({ ok: true, changes: { zip: "01234" } });
  });

  it("collapses line breaks, so an address stays on one line", () => {
    const r = validateAddressEdit(edit({ primary_street_address: "6701 Chester Ave\nApt 43", reason: "Fixed\nthe unit." }), current);
    expect(r).toMatchObject({ ok: true, changes: { primary_street_address: "6701 Chester Ave Apt 43" }, reason: "Fixed the unit." });
  });

  it("enforces length limits", () => {
    expect(validateAddressEdit(edit({ primary_street_address: "x".repeat(ADDRESS_MAX_STREET + 1) }), current).ok).toBe(false);
    expect(validateAddressEdit(edit({ primary_street_address: "x".repeat(ADDRESS_MAX_STREET) }), current).ok).toBe(true);
    expect(validateAddressEdit(edit({ reason: "x".repeat(ADDRESS_MAX_REASON + 1) }), current).ok).toBe(false);
  });

  it("works for an order that had no address stored (empty values count as different)", () => {
    const empty = { primary_street_address: null, city: null, state: "OR", zip: null, primary_phone_raw: null };
    expect(validateAddressEdit(edit(), empty)).toMatchObject({ ok: true, changedFields: ["primary_street_address", "city", "zip"] });
  });

  it("changes the state when a valid code is sent, upper-casing it", () => {
    const r = validateAddressEdit(edit({ state: "nv" }), current);
    expect(r).toMatchObject({ ok: true, changedFields: ["state"], changes: { state: "NV" } });
  });

  it("keeps the state on file when none is sent (older open tabs)", () => {
    const r = validateAddressEdit(edit({ city: "Salem" }), current);
    if (r.ok) expect(r.next.state).toBe("OR");
  });

  it("refuses a state that is not a US code", () => {
    const r = validateAddressEdit(edit({ state: "Nevada" }), current);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(/not a US state code/);
  });

  it("changes the phone and stores its digits too", () => {
    const r = validateAddressEdit(edit({ primary_phone_raw: "808-352-1013" }), current);
    expect(r).toMatchObject({ ok: true, changedFields: ["primary_phone_raw"], changes: { primary_phone_raw: "808-352-1013", primary_phone_normalized: "8083521013" } });
  });

  it("does not count the same phone in another format as a change", () => {
    expect(validateAddressEdit(edit({ primary_phone_raw: "(503) 555 0100" }), current).ok).toBe(false);
  });

  it("refuses a phone without 10 digits, and allows clearing it", () => {
    expect(validateAddressEdit(edit({ primary_phone_raw: "555-0100" }), current).ok).toBe(false);
    const r = validateAddressEdit(edit({ primary_phone_raw: "" }), current);
    expect(r).toMatchObject({ ok: true, changes: { primary_phone_raw: null, primary_phone_normalized: null } });
  });
});
