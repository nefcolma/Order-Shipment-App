import type { Kysely } from "kysely";
import type { Database } from "../db/types";
import { randomToken } from "./sessions";

// Shorter than the customer portal's 30-day TTL (this grants read access to
// the whole business's data, not just one family's own orders) but longer
// than staff's 12-hour session (this is a convenience entry point for
// occasional external viewers, not a daily-use work tool) — a deliberate
// middle ground.
const SMART_ACCESS_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export async function createSmartAccessSession(
  db: Kysely<Database>,
  meta: { ip?: string; userAgent?: string },
): Promise<{ token: string; expiresAt: string }> {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + SMART_ACCESS_SESSION_TTL_MS).toISOString();
  await db
    .insertInto("smart_access_sessions")
    .values({ id: token, expires_at: expiresAt, ip_address: meta.ip ?? null, user_agent: meta.userAgent ?? null })
    .execute();
  return { token, expiresAt };
}

export async function isValidSmartAccessSession(db: Kysely<Database>, token: string): Promise<boolean> {
  const session = await db.selectFrom("smart_access_sessions").select("expires_at").where("id", "=", token).executeTakeFirst();
  if (!session) return false;
  if (new Date(session.expires_at).getTime() < Date.now()) {
    await db.deleteFrom("smart_access_sessions").where("id", "=", token).execute();
    return false;
  }
  return true;
}

export async function destroySmartAccessSession(db: Kysely<Database>, token: string): Promise<void> {
  await db.deleteFrom("smart_access_sessions").where("id", "=", token).execute();
}
