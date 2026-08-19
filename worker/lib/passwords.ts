// 100,000 is the Workers runtime's hard ceiling for PBKDF2 (Web Crypto
// throws NotSupportedError above it — a documented DoS-prevention limit).
// OWASP's general PBKDF2-SHA256 guidance is higher (~210k+), but this is the
// actual platform maximum, confirmed by a real production failure the first
// time this ran outside local dev's simulator (which doesn't enforce the
// cap, so this bug was invisible until the first real deploy).
const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const KEY_BITS = 256;

async function deriveBits(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as BufferSource, iterations, hash: "SHA-256" },
    keyMaterial,
    KEY_BITS,
  );
  return new Uint8Array(bits);
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/** Format: pbkdf2$<iterations>$<saltB64>$<hashB64> */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const derived = await deriveBits(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${Buffer.from(salt).toString("base64")}$${Buffer.from(derived).toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isFinite(iterations) || iterations <= 0) return false;
  const salt = new Uint8Array(Buffer.from(parts[2] ?? "", "base64"));
  const expected = new Uint8Array(Buffer.from(parts[3] ?? "", "base64"));
  const actual = await deriveBits(password, salt, iterations);
  return timingSafeEqual(actual, expected);
}

export function isPasswordStrongEnough(password: string): boolean {
  return typeof password === "string" && password.length >= 12;
}
