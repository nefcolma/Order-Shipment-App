import { describe, it, expect } from "vitest";
import { validateCetRow } from "./cetValidation";
import type { CetRow } from "./cetParser";

function makeRow(overrides: Partial<CetRow> = {}): CetRow {
  return {
    rowNumber: 2,
    contractNumber: "8471000153045",
    saleDateRaw: "8/27/26",
    saleDate: "2026-08-27",
    saleEntryRaw: "8/27/26",
    saleEntryDate: "2026-08-27",
    purchaserName: "Doe, Jane",
    primaryStreetAddress: "1 Test St",
    secondaryAddress: "",
    city: "Testville",
    stateRaw: "CA",
    state: "CA",
    zip: "90210",
    primaryPhoneRaw: "",
    primaryPhoneNormalized: "",
    emailRaw: "",
    emailNormalized: "",
    beneficiaryName: "",
    beneficiaryLastName: "",
    beneficiaryFirstName: "",
    beneficiaryMiddleName: "",
    beneficiaryPrefix: "",
    salesTypeCd: "",
    salesStatusCd: "",
    salesNeedTypeCd: "",
    specialComments: "",
    rawSourceRow: {},
    ...overrides,
  };
}

const KNOWN_STATES = new Set(["CA", "TX", "FL", "AZ", "WA", "NV", "OR"]);

describe("validateCetRow", () => {
  it("passes a normal row for a state with an active hold rule", () => {
    const result = validateCetRow(makeRow({ state: "CA", stateRaw: "CA" }), KNOWN_STATES);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.hasActiveHoldRule).toBe(true);
  });

  // 2026-08-28: explicit user request — a valid state with no active hold
  // rule must no longer block the whole file. The row is still valid; the
  // caller (worker/routes/imports.ts) is responsible for parking it on
  // pending_hold_rule_state instead of computing a real hold period.
  it("does NOT block a row whose valid state has no active hold rule", () => {
    const result = validateCetRow(makeRow({ state: "VA", stateRaw: "VA" }), KNOWN_STATES);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.hasActiveHoldRule).toBe(false);
  });

  it("still blocks a missing state", () => {
    const result = validateCetRow(makeRow({ state: "", stateRaw: "" }), KNOWN_STATES);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.map((i) => i.issueCode)).toContain("MISSING_REQUIRED_FIELD");
  });

  it("still blocks a malformed (non-2-letter) state code", () => {
    const result = validateCetRow(makeRow({ state: "CALIF", stateRaw: "CALIF" }), KNOWN_STATES);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.map((i) => i.issueCode)).toContain("INVALID_STATE");
  });

  it("still blocks a missing contract number, unrelated to the hold-rule change", () => {
    const result = validateCetRow(makeRow({ contractNumber: "" }), KNOWN_STATES);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.map((i) => i.issueCode)).toContain("MISSING_REQUIRED_FIELD");
  });

  it("still blocks a missing ZIP, unrelated to the hold-rule change", () => {
    const result = validateCetRow(makeRow({ zip: "" }), KNOWN_STATES);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.map((i) => i.issueCode)).toContain("MISSING_REQUIRED_FIELD");
  });

  // 2026-09-17: reversed to prefer Beneficiary over Purchaser as the
  // shipping recipient — confirmed against real production data that
  // Purchaser is frequently a funeral-home staff member entering orders
  // for many different families, not the actual recipient (real example:
  // Purchaser "Gruwell, Lesli" / Beneficiary "Wheeler, Kay Ellen").
  it("uses the Beneficiary as the shipping recipient even when a Purchaser is also present", () => {
    const result = validateCetRow(
      makeRow({ purchaserName: "Gruwell, Lesli", beneficiaryName: "Wheeler, Kay Ellen" }),
      KNOWN_STATES,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.shippingRecipientName).toBe("Wheeler, Kay Ellen");
      expect(result.value.shippingRecipientSource).toBe("BENEFICIARY");
    }
  });

  it("falls back to the Purchaser only when the row has no usable Beneficiary name at all", () => {
    const result = validateCetRow(
      makeRow({ purchaserName: "Doe, Jane", beneficiaryName: "", beneficiaryFirstName: "", beneficiaryLastName: "" }),
      KNOWN_STATES,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.shippingRecipientName).toBe("Doe, Jane");
      expect(result.value.shippingRecipientSource).toBe("PURCHASER");
    }
  });

  it("builds the Beneficiary name from First/Last when the combined Beneficiary Name column is blank", () => {
    const result = validateCetRow(
      makeRow({
        purchaserName: "Doe, Jane",
        beneficiaryName: "",
        beneficiaryFirstName: "Kay",
        beneficiaryLastName: "Wheeler",
      }),
      KNOWN_STATES,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.shippingRecipientName).toBe("Kay Wheeler");
      expect(result.value.shippingRecipientSource).toBe("BENEFICIARY");
    }
  });

  it("still requires at least one usable name when both Purchaser and Beneficiary are blank", () => {
    const result = validateCetRow(
      makeRow({ purchaserName: "", beneficiaryName: "", beneficiaryFirstName: "", beneficiaryLastName: "" }),
      KNOWN_STATES,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.map((i) => i.issueCode)).toContain("MISSING_REQUIRED_FIELD");
  });
});
