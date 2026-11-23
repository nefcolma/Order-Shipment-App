import { describe, it, expect } from "vitest";
import { normalizeRecipientName, validateRecipientNameEdit, RECIPIENT_NAME_MAX } from "./recipientNameEdit";

describe("normalizeRecipientName", () => {
  it("collapses whitespace and line breaks into one line", () => {
    expect(normalizeRecipientName("  Wheeler,\n  Kay   Ellen ")).toBe("Wheeler, Kay Ellen");
  });

  it("drops a Legacy_ prefix copied from the screen, in any case", () => {
    expect(normalizeRecipientName("Legacy_Kay Ellen Wheeler")).toBe("Kay Ellen Wheeler");
    expect(normalizeRecipientName("LEGACY_ Kay Wheeler")).toBe("Kay Wheeler");
  });

  it("keeps 'legacy' when it is part of a real name, not the prefix", () => {
    expect(normalizeRecipientName("Legacy Funeral Home")).toBe("Legacy Funeral Home");
  });
});

describe("validateRecipientNameEdit", () => {
  it("accepts a new name with a reason", () => {
    expect(validateRecipientNameEdit({ name: "Smith, Gary R", reason: "Customer asked to ship to her husband." }, "Smith, Adam L")).toEqual({
      ok: true,
      name: "Smith, Gary R",
      reason: "Customer asked to ship to her husband.",
    });
  });

  it("requires a name", () => {
    expect(validateRecipientNameEdit({ name: "   ", reason: "Customer request" }, "Smith, Adam L")).toMatchObject({ ok: false });
    expect(validateRecipientNameEdit({ name: "Legacy_", reason: "Customer request" }, "Smith, Adam L")).toMatchObject({ ok: false });
  });

  it("requires a reason", () => {
    const r = validateRecipientNameEdit({ name: "Smith, Gary R", reason: " a " }, "Smith, Adam L");
    expect(r).toEqual({ ok: false, message: "A reason for the change is required." });
  });

  it("refuses a name that is too long", () => {
    const r = validateRecipientNameEdit({ name: "x".repeat(RECIPIENT_NAME_MAX + 1), reason: "Customer request" }, "Smith");
    expect(r.ok).toBe(false);
  });

  it("refuses the same name, even with different spacing or the Legacy_ prefix", () => {
    expect(validateRecipientNameEdit({ name: "Legacy_Smith,  Adam L", reason: "Customer request" }, "Smith, Adam L")).toMatchObject({ ok: false });
  });

  it("treats a change of letter case as a change (a typo fix)", () => {
    expect(validateRecipientNameEdit({ name: "McDonald, Ann", reason: "Spelling" }, "Mcdonald, Ann")).toMatchObject({ ok: true });
  });
});
