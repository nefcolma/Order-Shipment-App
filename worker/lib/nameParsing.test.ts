import { describe, expect, it } from "vitest";
import { formatBillToName, extractLastName, lastNamesMatch } from "./nameParsing";

describe("formatBillToName", () => {
  it("reorders a simple Last, First Middle name", () => {
    expect(formatBillToName("Rand, Marsha A")).toBe("Marsha A Rand");
  });

  it("reorders a Last, First name with no middle name", () => {
    expect(formatBillToName("Ciapusci, Thomas")).toBe("Thomas Ciapusci");
  });

  it("appends trailing suffix segments after the last name, skipping empty ones", () => {
    expect(formatBillToName("LeBlanc, Donald Joseph, , Jr.")).toBe("Donald Joseph LeBlanc Jr.");
  });

  it("returns the name unchanged when there is no comma", () => {
    expect(formatBillToName("Marsha A Rand")).toBe("Marsha A Rand");
  });

  it("collapses extra whitespace", () => {
    expect(formatBillToName("Rand,   Marsha   A")).toBe("Marsha A Rand");
  });
});

describe("extractLastName (generational suffix, 2026-09-11)", () => {
  it("skips a trailing 'Jr.' when the name has no comma to delimit the surname", () => {
    const order = {
      shipping_recipient_source: "PURCHASER" as const,
      beneficiary_last_name: null,
      purchaser_name: "Jose A Ortiz Jr.",
      shipping_recipient_name: "Jose A Ortiz Jr.",
    };
    expect(extractLastName(order)).toBe("ORTIZ");
  });

  it("skips 'III' the same way, still landing on the real surname", () => {
    const order = {
      shipping_recipient_source: "PURCHASER" as const,
      beneficiary_last_name: null,
      purchaser_name: "Robert Ellis Kemp III",
      shipping_recipient_name: "Robert Ellis Kemp III",
    };
    expect(extractLastName(order)).toBe("KEMP");
  });

  it("still uses the plain last token when there is no suffix", () => {
    const order = {
      shipping_recipient_source: "PURCHASER" as const,
      beneficiary_last_name: null,
      purchaser_name: "Dean W Wibbert",
      shipping_recipient_name: "Dean W Wibbert",
    };
    expect(extractLastName(order)).toBe("WIBBERT");
  });
});

describe("lastNamesMatch (hyphenated compound surnames, 2026-09-11)", () => {
  it("matches identical last names", () => {
    expect(lastNamesMatch("TURLEY", "TURLEY")).toBe(true);
  });

  it("matches a hyphenated compound against one of its own segments", () => {
    expect(lastNamesMatch("FOSTER-TURLEY", "TURLEY")).toBe(true);
    expect(lastNamesMatch("TURLEY", "FOSTER-TURLEY")).toBe(true);
  });

  it("does not match a merely similar last name (no shared hyphen segment)", () => {
    expect(lastNamesMatch("WILLIAMS", "WILLIAM")).toBe(false);
    expect(lastNamesMatch("PERKINS", "APARISIO")).toBe(false);
  });
});
