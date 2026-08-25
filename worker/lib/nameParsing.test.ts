import { describe, expect, it } from "vitest";
import { formatBillToName } from "./nameParsing";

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
