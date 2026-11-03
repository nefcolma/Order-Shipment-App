import { describe, expect, it } from "vitest";
import {
  addressKey,
  addressesDiffer,
  conflictKey,
  incomingMatchesExisting,
  nameKey,
  nameTokens,
  namesAreSamePerson,
  parseIncoming,
  serializeIncoming,
  type NameConflictIncoming,
} from "./nameConflicts";

describe("nameTokens", () => {
  it("ignores case, commas, punctuation and the Legacy_ prefix", () => {
    expect(nameTokens("Henley, Jill A")).toEqual(nameTokens("Legacy_Jill A Henley"));
    expect(nameTokens('"Jill A Henley"')).toEqual(["a", "henley", "jill"]);
  });

  it("returns an empty list for blank input", () => {
    expect(nameTokens("")).toEqual([]);
    expect(nameTokens(null)).toEqual([]);
    expect(nameTokens("  ,  ")).toEqual([]);
  });

  it("keeps accented letters", () => {
    expect(nameTokens("Peña, José")).toEqual(["josé", "peña"]);
  });
});

describe("namesAreSamePerson", () => {
  it("treats Last, First and First Last as the same person", () => {
    expect(namesAreSamePerson("Henley, Jill A", "Jill A Henley")).toBe(true);
    expect(namesAreSamePerson("Legacy_Jill A Henley", "Henley, Jill A")).toBe(true);
  });

  it("flags the real Henley vs Hensley spelling difference", () => {
    expect(namesAreSamePerson("Henley, Jill A", "Hensley, Jill A")).toBe(false);
    expect(namesAreSamePerson("Legacy_Jill A Henley", "Legacy_Jill A Hensley")).toBe(false);
  });

  it("tolerates a dropped middle initial when both names have 2+ tokens", () => {
    expect(namesAreSamePerson("Hensley, Jill A", "Jill Hensley")).toBe(true);
  });

  it("does not treat a lone surname as the same as a full name", () => {
    expect(namesAreSamePerson("Hensley", "Jill A Hensley")).toBe(false);
  });

  it("flags a completely different person at the same Order Number", () => {
    expect(namesAreSamePerson("Dempsey, Donna Patricia", "Bowen, Mary Louise")).toBe(false);
  });

  it("never matches blank names", () => {
    expect(namesAreSamePerson("", "")).toBe(false);
    expect(namesAreSamePerson("Jill Henley", "")).toBe(false);
  });
});

describe("incomingMatchesExisting", () => {
  it("matches when the incoming name equals ANY stored name field", () => {
    const existing = {
      shipping_recipient_name: "Wheeler, Kay Ellen",
      purchaser_name: "Gruwell, Lesli",
      beneficiary_name: "Wheeler, Kay Ellen",
    };
    expect(incomingMatchesExisting("Lesli Gruwell", existing)).toBe(true);
    expect(incomingMatchesExisting("Kay Ellen Wheeler", existing)).toBe(true);
    expect(incomingMatchesExisting("Somebody Else", existing)).toBe(false);
  });

  it("copes with null stored fields", () => {
    const existing = { shipping_recipient_name: "Henley, Jill A", purchaser_name: null, beneficiary_name: null };
    expect(incomingMatchesExisting("Hensley, Jill A", existing)).toBe(false);
    expect(incomingMatchesExisting("Jill A Henley", existing)).toBe(true);
  });
});

describe("conflict keys + serialization", () => {
  const incoming: NameConflictIncoming = {
    shippingRecipientName: "Hensley, Jill A",
    shippingRecipientSource: "BENEFICIARY",
    purchaserName: "Funeral Home Staff",
    beneficiaryName: "Hensley, Jill A",
    beneficiaryLastName: "Hensley",
    beneficiaryFirstName: "Jill",
    beneficiaryMiddleName: "A",
    beneficiaryPrefix: "",
    primaryStreetAddress: "1 Main St",
    secondaryAddress: "",
    city: "Austin",
    zip: "78701",
  };

  it("builds the same key regardless of word order, Legacy_ prefix or address punctuation", () => {
    const k = (id: string, name: string, street: string, zip = "78701") => conflictKey(id, name, street, "Austin", zip);
    expect(k("order-1", "Hensley, Jill A", "10 Elm St.")).toBe(k("order-1", "Legacy_Jill A Hensley", "10 ELM ST"));
    expect(k("order-1", "Hensley, Jill A", "10 Elm St")).not.toBe(k("order-2", "Hensley, Jill A", "10 Elm St"));
    // The same person at a DIFFERENT address is a different row, so a decision about one doesn't cover the other.
    expect(k("order-1", "Hensley, Jill A", "10 Elm St")).not.toBe(k("order-1", "Hensley, Jill A", "99 New Blvd"));
    expect(nameKey("Hensley, Jill A")).toBe("a hensley jill");
  });

  it("round-trips the incoming payload", () => {
    expect(parseIncoming(serializeIncoming(incoming))).toEqual(incoming);
  });

  it("returns null for missing or malformed payloads", () => {
    expect(parseIncoming(null)).toBeNull();
    expect(parseIncoming("not json")).toBeNull();
    expect(parseIncoming("{}")).toBeNull();
  });
});

describe("addressKey / addressesDiffer", () => {
  const onFile = { primary_street_address: "202 Canopy Oak Ln", city: "Ponte Vedra", zip: "32081" };
  const same = { primaryStreetAddress: "202 Canopy Oak Ln", city: "Ponte Vedra", zip: "32081" };

  it("ignores case, punctuation and ZIP+4 when comparing", () => {
    expect(addressesDiffer(onFile, { ...same, primaryStreetAddress: "202 CANOPY OAK LN.", zip: "32081-1234" })).toBe(false);
    expect(addressKey("1410 S. Acacia Ave.", "Fullerton", "92831-1234")).toBe(addressKey("1410 s acacia ave", "FULLERTON", "92831"));
  });

  it("flags a different street, city or ZIP", () => {
    expect(addressesDiffer(onFile, { ...same, primaryStreetAddress: "99 New Address Blvd" })).toBe(true);
    expect(addressesDiffer(onFile, { ...same, city: "Jacksonville" })).toBe(true);
    expect(addressesDiffer(onFile, { ...same, zip: "32082" })).toBe(true);
  });

  it("treats a missing ZIP on file as missing data, not a different address", () => {
    expect(addressesDiffer({ ...onFile, zip: null }, same)).toBe(false);
    expect(addressesDiffer(onFile, { ...same, zip: "" })).toBe(false);
  });

  it("treats a blank street on either side as unknown, not different", () => {
    expect(addressesDiffer({ ...onFile, primary_street_address: null }, same)).toBe(false);
    expect(addressesDiffer(onFile, { ...same, primaryStreetAddress: "" })).toBe(false);
  });
});
