import { describe, expect, it } from "vitest";
import {
  buildInvoiceLines,
  formatBillingAddress,
  customerNameFor,
  dueDateFor,
  firstBillingWeekEnd,
  formatInvoiceNumber,
  isPoBoxAddress,
  isThursday,
  isUrnOnlyRemark,
  locationCodeFor,
  normalizeLines,
  staleDraftMessage,
  sumLines,
  thursdayOnOrAfter,
  weekStartFor,
  type BillableOrder,
  type FeeSchedule,
} from "./billing";

const FEES: FeeSchedule = {
  prepaid: 6.68,
  urn: 45.15,
  qr: 3,
  shipping: 19.49,
  combinedDiscount: 3,
  poBox: 15,
  handling: 1.5,
  bookShipping: 5,
  addressCorrection: 25,
  returnHandling: 3.6,
};

let seq = 0;
function order(partial: Partial<BillableOrder> & Pick<BillableOrder, "category">): BillableOrder {
  seq += 1;
  return {
    orderId: `o${seq}`,
    contractNumber: `8371000${String(100000 + seq)}`,
    labelDate: "2026-10-15",
    isCombined: false,
    isPoBox: false,
    isUrnOnly: false,
    ...partial,
  };
}
const many = (n: number, partial: Parameters<typeof order>[0]) => Array.from({ length: n }, () => order(partial));
const total = (orders: BillableOrder[]) => sumLines(buildInvoiceLines(orders, FEES));

// These are the REAL invoices the owner sent as samples (Odoo INV/2026/019xx, week Fri 10/09 - Thu 10/15).
describe("buildInvoiceLines reproduces the real Odoo invoices", () => {
  it("INV/2026/01954 (8371): 2 combined Legacy, 1 urn-only, 1 Smart — $280.10", () => {
    const orders = [
      order({ category: "LEGACY", isCombined: true, labelDate: "2026-10-15", contractNumber: "837130003641" }),
      order({ category: "LEGACY", isCombined: true, labelDate: "2026-10-15", contractNumber: "837130003642" }),
      order({ category: "SMART", isUrnOnly: true, labelDate: "2026-10-12", contractNumber: "8371000155559" }),
      order({ category: "SMART", labelDate: "2026-10-09", contractNumber: "837130003637" }),
    ];
    const lines = buildInvoiceLines(orders, FEES);
    expect(sumLines(lines)).toBe(280.1);
    const shipping = lines.find((l) => l.kind === "SHIPPING")!;
    expect([shipping.quantity, shipping.unitPrice, shipping.amount]).toEqual([4, 19.49, 77.96]);
    const discount = lines.find((l) => l.kind === "COMBINED_DISCOUNT")!;
    expect([discount.quantity, discount.unitPrice, discount.amount]).toEqual([2, -3, -6]);
    // The urn-only order has a urn line, NO prepaid line, and one handling line naming it.
    const urnOnly = lines.filter((l) => l.description.startsWith("8371000155559") && l.kind === "ORDER_ITEM");
    expect(urnOnly.map((l) => l.productLabel)).toEqual(["Urn"]);
    expect(lines.filter((l) => l.kind === "HANDLING").map((l) => l.description)).toEqual(["Handling Fee - Smarts\n8371000155559 - 10/12/2026"]);
  });

  it("INV/2026/01945 (generic): 4 urn-only orders — $264.56", () => {
    expect(total(many(4, { category: "SMART", isUrnOnly: true }))).toBe(264.56);
  });

  it("INV/2026/01947 (8101): 2 Legacy + 2 Smart, all combined — $279.28", () => {
    expect(total([...many(2, { category: "LEGACY", isCombined: true }), ...many(2, { category: "SMART", isCombined: true })])).toBe(279.28);
  });

  it("INV/2026/01949 (8103): a combined Legacy pair, an urn-only, two Smart — $351.42", () => {
    expect(
      total([
        ...many(2, { category: "LEGACY", isCombined: true }),
        order({ category: "SMART", isUrnOnly: true }),
        ...many(2, { category: "SMART" }),
      ]),
    ).toBe(351.42);
  });

  it("INV/2026/01952 (8303): 4 Legacy + 1 Smart, 2 combined — $362.60", () => {
    expect(total([...many(2, { category: "LEGACY", isCombined: true }), ...many(2, { category: "LEGACY" }), order({ category: "SMART" })])).toBe(362.6);
  });

  it("INV/2026/01953 (8304): a single Smart order — $71.32", () => {
    expect(total([order({ category: "SMART" })])).toBe(71.32);
  });

  it("INV/2026/01950 (8104): 19 Legacy, 18 in combined pairs — $1,358.08", () => {
    expect(total([...many(18, { category: "LEGACY", isCombined: true }), order({ category: "LEGACY" })])).toBe(1358.08);
  });

  it("INV/2026/01951 (8301): 23 Legacy, 10 combined — $1,679.36", () => {
    expect(total([...many(10, { category: "LEGACY", isCombined: true }), ...many(13, { category: "LEGACY" })])).toBe(1679.36);
  });

  it("INV/2026/01946 (8100): 10 Legacy + 3 Smart, 8 combined — $933.16", () => {
    expect(total([...many(8, { category: "LEGACY", isCombined: true }), ...many(2, { category: "LEGACY" }), ...many(3, { category: "SMART" })])).toBe(933.16);
  });

  it("INV/2026/01948 (8102): 15 Legacy + 2 Smart, 10 combined — $1,227.44", () => {
    expect(total([...many(10, { category: "LEGACY", isCombined: true }), ...many(5, { category: "LEGACY" }), ...many(2, { category: "SMART" })])).toBe(1227.44);
  });
});

describe("buildInvoiceLines details", () => {
  it("orders items newest day first, each order's items together, summary lines last", () => {
    const lines = buildInvoiceLines(
      [
        order({ category: "LEGACY", labelDate: "2026-10-09", contractNumber: "837130000001" }),
        order({ category: "SMART", labelDate: "2026-10-15", contractNumber: "837130000002" }),
      ],
      FEES,
    );
    expect(lines.map((l) => `${l.kind}:${l.description}:${l.productLabel ?? ""}`)).toEqual([
      "ORDER_ITEM:837130000002 - 10/15/2026:Prepaid",
      "ORDER_ITEM:837130000002 - 10/15/2026:Urn",
      "ORDER_ITEM:837130000001 - 10/09/2026:Prepaid",
      "ORDER_ITEM:837130000001 - 10/09/2026:Urn",
      "ORDER_ITEM:837130000001 - 10/09/2026:QR code (Legacy)",
      "SHIPPING:Shipping Fee:Shipping",
    ]);
  });

  it("prints the delivery address under the order's first line only", () => {
    const lines = buildInvoiceLines(
      [order({ category: "LEGACY", contractNumber: "8371000555555", labelDate: "2026-10-15", isPoBox: true, address: "PO Box 93, Black Diamond, WA 98010" })],
      FEES,
    );
    const items = lines.filter((l) => l.kind === "ORDER_ITEM").map((l) => l.description);
    expect(items).toEqual([
      "8371000555555 - 10/15/2026\nPO Box 93, Black Diamond, WA 98010",
      "8371000555555 - 10/15/2026",
      "8371000555555 - 10/15/2026",
    ]);
    // The address never changes what is billed.
    expect(sumLines(lines)).toBe(sumLines(buildInvoiceLines([order({ category: "LEGACY", isPoBox: true })], FEES)));
  });

  it("an urn-only order carries the address on its Urn line", () => {
    const lines = buildInvoiceLines([order({ category: "SMART", contractNumber: "8371000555556", isUrnOnly: true, address: "1 Main St, Austin, TX 78701" })], FEES);
    expect(lines.filter((l) => l.kind === "ORDER_ITEM").map((l) => l.description)).toEqual(["8371000555556 - 10/15/2026\n1 Main St, Austin, TX 78701"]);
  });

  it("formats the address on one line, leaving out the Legacy Link marker", () => {
    expect(formatBillingAddress("  6701 Chester Ave,  Apt 43 ", "Legacy Link", "Los Angeles", "CA", "90001")).toBe("6701 Chester Ave, Apt 43, Los Angeles, CA 90001");
    expect(formatBillingAddress("10 Elm St", "Unit 4", "Reno", "NV", null)).toBe("10 Elm St, Unit 4, Reno, NV");
    expect(formatBillingAddress(null, null, null, null, null)).toBeNull();
  });

  it("adds a PO Box line per PO Box order", () => {
    const lines = buildInvoiceLines([order({ category: "SMART", isPoBox: true, contractNumber: "8371000999999" })], FEES);
    const po = lines.find((l) => l.kind === "PO_BOX")!;
    expect([po.description, po.amount]).toEqual(["PO Box Address Fee 8371000999999", 15]);
    expect(sumLines(lines)).toBe(71.32 + 15);
  });

  it("an invoice with no orders has no lines", () => {
    expect(buildInvoiceLines([], FEES)).toEqual([]);
  });

  it("uses the fee schedule it is given (a price change flows into the invoice)", () => {
    expect(sumLines(buildInvoiceLines([order({ category: "SMART" })], { ...FEES, shipping: 20, prepaid: 7 }))).toBe(7 + 45.15 + 20);
  });
});

describe("detection helpers", () => {
  it("recognizes urn-only remarks strictly", () => {
    for (const r of ["1 URN", "1 urn", "URN", "urn only", " 1 URN ", "1x urn", "1 URN."]) expect(isUrnOnlyRemark(r)).toBe(true);
    for (const r of ["1 BOOK", "2 BOOKS", "1 urn, 1 book", "hold urn", "Mary shipped book - urn later", "", null, undefined, "Imminent"]) expect(isUrnOnlyRemark(r)).toBe(false);
  });

  it("recognizes PO Box addresses", () => {
    for (const a of ["P.O. Box 93", "PO Box 123", "po box 9", "POBOX 4", "Post Office Box 7"]) expect(isPoBoxAddress(a)).toBe(true);
    for (const a of ["1900 Saint James PL STE 300", "12 Boxwood Ln", "Pomona Blvd"]) expect(isPoBoxAddress(a)).toBe(false);
    expect(isPoBoxAddress("1 Main St", "PO Box 5")).toBe(true);
  });

  it("derives the location from the Order Number", () => {
    expect(locationCodeFor("837130003641")).toBe("8371");
    expect(locationCodeFor("8371000155559")).toBe("8371");
    expect(locationCodeFor("NEW ORDER")).toBe("GENERAL");
    expect(locationCodeFor("")).toBe("GENERAL");
    expect(locationCodeFor(null)).toBe("GENERAL");
    expect(customerNameFor("8371")).toBe("Smart Cremation 8371");
    expect(customerNameFor("GENERAL")).toBe("Smart Cremation");
  });
});

describe("dates and numbers", () => {
  it("works out Friday..Thursday weeks", () => {
    expect(isThursday("2026-10-22")).toBe(true);
    expect(isThursday("2026-10-21")).toBe(false);
    expect(thursdayOnOrAfter("2026-10-20")).toBe("2026-10-22");
    expect(thursdayOnOrAfter("2026-10-22")).toBe("2026-10-22");
    expect(thursdayOnOrAfter("2026-10-23")).toBe("2026-10-29");
    expect(weekStartFor("2026-10-22")).toBe("2026-10-16");
    expect(firstBillingWeekEnd()).toBe("2026-10-22");
  });

  it("due date is 45 days after the invoice date (the sample: 10/15 -> 11/29)", () => {
    expect(dueDateFor("2026-10-15")).toBe("2026-11-29");
  });

  it("formats invoice numbers in the app's own series", () => {
    expect(formatInvoiceNumber(2026, 1)).toBe("INV-SC/2026/00001");
    expect(formatInvoiceNumber(2026, 1976)).toBe("INV-SC/2026/01976");
  });
});

describe("normalizeLines", () => {
  it("recomputes amounts and ignores the client's amount", () => {
    const r = normalizeLines([{ kind: "MANUAL", description: " Shipping Fee ", quantity: 4, unitPrice: 19.49, amount: 1 }]);
    expect(r.ok && r.lines[0]).toMatchObject({ description: "Shipping Fee", quantity: 4, unitPrice: 19.49, amount: 77.96 });
  });

  it("falls back to MANUAL for an unknown kind", () => {
    const r = normalizeLines([{ kind: "HACK", description: "x", quantity: 1, unitPrice: 1 }]);
    expect(r.ok && r.lines[0]!.kind).toBe("MANUAL");
  });

  it("rejects bad input", () => {
    expect(normalizeLines("nope").ok).toBe(false);
    expect(normalizeLines([{ description: "", quantity: 1, unitPrice: 1 }]).ok).toBe(false);
    expect(normalizeLines([{ description: "x", quantity: 0, unitPrice: 1 }]).ok).toBe(false);
    expect(normalizeLines([{ description: "x", quantity: "abc", unitPrice: 1 }]).ok).toBe(false);
    expect(normalizeLines([{ description: "x", quantity: 1, unitPrice: Infinity }]).ok).toBe(false);
    expect(normalizeLines([{ description: "x".repeat(400), quantity: 1, unitPrice: 1 }]).ok).toBe(false);
  });

  it("allows negative quantities and prices (discounts and credits)", () => {
    const r = normalizeLines([{ description: "Credit", quantity: 1, unitPrice: -10 }]);
    expect(r.ok && r.lines[0]!.amount).toBe(-10);
  });
});

describe("staleDraftMessage", () => {
  it("names the orders and says how to fix it", () => {
    const msg = staleDraftMessage(["8500000152225", "8100000153001"]);
    expect(msg).toContain("2 order(s) on this draft are already marked Invoice = Yes");
    expect(msg).toContain("8100000153001, 8500000152225"); // sorted
    expect(msg).toContain("Rebuild the draft");
    expect(msg).toContain("discard it if nothing is left to bill");
    expect(msg).toContain("clear its Invoice on the Shipped tab");
  });

  it("counts an order once and shortens a long list", () => {
    expect(staleDraftMessage(["8500000000001", "8500000000001"])).toContain("1 order(s)");
    const many = Array.from({ length: 8 }, (_, i) => `850000000000${i}`);
    const msg = staleDraftMessage(many);
    expect(msg).toContain("8 order(s)");
    expect(msg).toContain("(+3 more)");
    expect(msg).not.toContain("8500000000007");
  });
});
