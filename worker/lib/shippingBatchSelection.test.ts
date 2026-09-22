import { describe, expect, it } from "vitest";
import { applyApprovedOrderSelection } from "./shippingBatchSelection";

describe("applyApprovedOrderSelection", () => {
  const orders = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("passes every eligible order through unchanged when approvedIds is null (legacy/unfiltered call)", () => {
    const result = applyApprovedOrderSelection(orders, null);
    expect(result.finalOrders).toEqual(orders);
    expect(result.skippedNoLongerEligibleCount).toBe(0);
  });

  it("returns nothing when the approved set is empty", () => {
    const result = applyApprovedOrderSelection(orders, new Set());
    expect(result.finalOrders).toEqual([]);
    expect(result.skippedNoLongerEligibleCount).toBe(0);
  });

  it("keeps every order when every id is approved", () => {
    const result = applyApprovedOrderSelection(orders, new Set(["a", "b", "c"]));
    expect(result.finalOrders).toEqual(orders);
    expect(result.skippedNoLongerEligibleCount).toBe(0);
  });

  it("keeps only the approved subset, preserving the original order", () => {
    const result = applyApprovedOrderSelection(orders, new Set(["c", "a"]));
    expect(result.finalOrders).toEqual([{ id: "a" }, { id: "c" }]);
    expect(result.skippedNoLongerEligibleCount).toBe(0);
  });

  it("silently drops an approved id that raced out of eligibility, and counts it", () => {
    // "z" was approved (shown in a stale preview) but is no longer in the
    // real eligible set — must never be force-included.
    const result = applyApprovedOrderSelection(orders, new Set(["a", "z"]));
    expect(result.finalOrders).toEqual([{ id: "a" }]);
    expect(result.skippedNoLongerEligibleCount).toBe(1);
  });

  it("never sweeps in an eligible order that wasn't approved, even though it's real and current", () => {
    // "b" is genuinely eligible right now but was never in the approved
    // set (deselected, or became eligible after the preview loaded) —
    // must be excluded either way.
    const result = applyApprovedOrderSelection(orders, new Set(["a"]));
    expect(result.finalOrders).toEqual([{ id: "a" }]);
    expect(result.finalOrders.some((o) => o.id === "b")).toBe(false);
  });

  it("a duplicate id in the approved Set doesn't inflate the skipped count (Set already dedupes)", () => {
    const approved = new Set(["a", "a", "z"]); // Set literal collapses duplicates on construction
    expect(approved.size).toBe(2);
    const result = applyApprovedOrderSelection(orders, approved);
    expect(result.finalOrders).toEqual([{ id: "a" }]);
    expect(result.skippedNoLongerEligibleCount).toBe(1);
  });
});
