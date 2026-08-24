/**
 * Ported line-for-line from EasyPost's own Node SDK
 * (src/utils/util.js#validateWebhook in EasyPost/easypost-node), using Web
 * Crypto instead of node:crypto so it runs natively in the Workers runtime.
 * Do not "simplify" this without re-checking against that source — the
 * weight-field regex fix in particular is a real, documented quirk (their
 * own float-to-string serialization can drop a trailing ".0", which would
 * otherwise make every signature with a "weight" field fail to verify) and
 * looks like a bug until you know why it's there.
 */

function fixWeightFloatSerialization(body: string): string {
  return body.replace(/("weight":\s*)(\d+)(\s*)(?=,|\})/g, "$1$2.0");
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret.normalize("NFKD")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Buffer.from(signature).toString("hex");
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const aBytes = new TextEncoder().encode(a);
  const bBytes = new TextEncoder().encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  return diff === 0;
}

export interface EasyPostWebhookEvent {
  id: string;
  object: "Event";
  mode: "test" | "production";
  description: string;
  result: Record<string, unknown>;
  previous_attributes: Record<string, unknown>;
  created_at: string;
}

export async function validateEasyPostWebhook(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecret: string,
): Promise<{ valid: true; event: EasyPostWebhookEvent } | { valid: false }> {
  if (!signatureHeader) return { valid: false };

  const correctedBody = fixWeightFloatSerialization(rawBody);
  const expectedSignature = `hmac-sha256-hex=${await hmacSha256Hex(webhookSecret, correctedBody)}`;

  if (!timingSafeEqualStr(signatureHeader, expectedSignature)) return { valid: false };

  try {
    return { valid: true, event: JSON.parse(correctedBody) as EasyPostWebhookEvent };
  } catch {
    return { valid: false };
  }
}
