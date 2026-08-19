import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import { validateEasyPostWebhook } from "./easypostWebhook";

const SECRET = "whsec_test_secret_123";

function independentSignature(body: string): string {
  // Computed via Node's crypto module — a genuinely different code path
  // than the Web Crypto implementation under test, not just re-running the
  // same logic against itself.
  const digest = createHmac("sha256", Buffer.from(SECRET.normalize("NFKD"), "utf8")).update(body, "utf8").digest("hex");
  return `hmac-sha256-hex=${digest}`;
}

describe("validateEasyPostWebhook", () => {
  it("accepts a correctly signed body", async () => {
    const body = JSON.stringify({ id: "evt_123", description: "tracker.updated" });
    const result = await validateEasyPostWebhook(body, independentSignature(body), SECRET);
    expect(result.valid).toBe(true);
  });

  it("rejects a body with no signature header", async () => {
    const body = JSON.stringify({ id: "evt_123" });
    const result = await validateEasyPostWebhook(body, null, SECRET);
    expect(result.valid).toBe(false);
  });

  it("rejects a tampered body", async () => {
    const original = JSON.stringify({ id: "evt_123", description: "tracker.updated" });
    const signature = independentSignature(original);
    const tampered = JSON.stringify({ id: "evt_999", description: "tracker.updated" });
    const result = await validateEasyPostWebhook(tampered, signature, SECRET);
    expect(result.valid).toBe(false);
  });

  it("rejects a signature computed with the wrong secret", async () => {
    const body = JSON.stringify({ id: "evt_123" });
    const wrongSecretSig = `hmac-sha256-hex=${createHmac("sha256", Buffer.from("wrong-secret", "utf8")).update(body, "utf8").digest("hex")}`;
    const result = await validateEasyPostWebhook(body, wrongSecretSig, SECRET);
    expect(result.valid).toBe(false);
  });

  it("applies the weight-field float fix identically on both sides, so a real EasyPost payload with an integer weight still verifies", async () => {
    const bodyAsEasyPostWouldSendIt = '{"id":"evt_1","result":{"weight":5}}'; // integer, no ".0"
    // Independent signer must also apply the same fix to match what
    // EasyPost's own server actually signed (see fixWeightFloatSerialization).
    const corrected = '{"id":"evt_1","result":{"weight":5.0}}';
    const result = await validateEasyPostWebhook(bodyAsEasyPostWouldSendIt, independentSignature(corrected), SECRET);
    expect(result.valid).toBe(true);
    expect(result.valid && (result.event.result as { weight: number }).weight).toBe(5);
  });
});
