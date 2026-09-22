import { describe, it, expect } from "vitest";
import { guessCarrierFromTrackingNumber } from "./carrierGuess";

describe("guessCarrierFromTrackingNumber", () => {
  it("recognizes a UPS number by its 1Z prefix", () => {
    expect(guessCarrierFromTrackingNumber("1Z999AA10123456784")).toBe("UPS");
    expect(guessCarrierFromTrackingNumber("1z999aa10123456784")).toBe("UPS"); // case-insensitive
  });

  it("recognizes a USPS number by its 20-22 digit length and 94/93/92/82 prefix", () => {
    expect(guessCarrierFromTrackingNumber("9405536208303301947424")).toBe("USPS");
    expect(guessCarrierFromTrackingNumber("9434636208303364341114")).toBe("USPS");
  });

  it("recognizes a FedEx number by its plain 12-digit length", () => {
    expect(guessCarrierFromTrackingNumber("383109520802")).toBe("FedEx");
  });

  it("returns null for an unrecognized format rather than guessing", () => {
    expect(guessCarrierFromTrackingNumber("ABC123")).toBeNull();
    expect(guessCarrierFromTrackingNumber("")).toBeNull();
    expect(guessCarrierFromTrackingNumber("12345")).toBeNull();
  });

  it("trims surrounding whitespace before matching", () => {
    expect(guessCarrierFromTrackingNumber("  383109520802  ")).toBe("FedEx");
  });
});
