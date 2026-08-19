import type { Kysely } from "kysely";
import type { Database, User } from "../db/types";

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours — internal ops tool, not public-facing

export function randomToken(bytes = 32): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return Buffer.from(buf).toString("base64url");
}

export async function createSession(
  db: Kysely<Database>,
  userId: string,
  meta: { ip?: string; userAgent?: string },
): Promise<{ token: string; expiresAt: string }> {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await db
    .insertInto("sessions")
    .values({
      id: token,
      user_id: userId,
      expires_at: expiresAt,
      ip_address: meta.ip ?? null,
      user_agent: meta.userAgent ?? null,
    })
    .execute();
  return { token, expiresAt };
}

export async function getSessionUser(db: Kysely<Database>, token: string): Promise<User | null> {
  const session = await db.selectFrom("sessions").selectAll().where("id", "=", token).executeTakeFirst();
  if (!session) return null;
  if (new Date(session.expires_at).getTime() < Date.now()) {
    await db.deleteFrom("sessions").where("id", "=", token).execute();
    return null;
  }
  const user = await db.selectFrom("users").selectAll().where("id", "=", session.user_id).executeTakeFirst();
  if (!user || !user.active) return null;
  return user;
}

export async function destroySession(db: Kysely<Database>, token: string): Promise<void> {
  await db.deleteFrom("sessions").where("id", "=", token).execute();
}
