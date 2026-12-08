import { describe, it, expect } from "vitest";
import { isNonSmartLabel } from "./labelSource";

describe("isNonSmartLabel", () => {
  it("allows Smart sale-order references and labels with no reference", () => {
    expect(isNonSmartLabel("S61316 - GW/OUT/57819")).toBe(false);
    expect(isNonSmartLabel("s61316 - GW/OUT/57819")).toBe(false);
    expect(isNonSmartLabel(null)).toBe(false);
    expect(isNonSmartLabel("   ")).toBe(false);
  });

  it("rejects web-store references (the real 8471000159012 case and the other shapes seen)", () => {
    expect(isNonSmartLabel("167100001500 - TX/OUT/74294", "8471000159012")).toBe(true);
    expect(isNonSmartLabel("#107021 - TX/OUT/74327")).toBe(true);
    expect(isNonSmartLabel("UPD-848947 - TX/OUT/74069")).toBe(true);
    expect(isNonSmartLabel("some free text")).toBe(true);
  });

  it("allows any reference that carries the order's own Order Number", () => {
    expect(isNonSmartLabel("8471000159012", "8471000159012")).toBe(false);
    expect(isNonSmartLabel("Order 8471000159012 urn", "8471000159012")).toBe(false);
    expect(isNonSmartLabel("8471000159012", "")).toBe(true);
  });
});
