import type { Kysely } from "kysely";
import type { Database, Customer } from "../db/types";
import { randomToken } from "./sessions";

// 30 days — a public consumer account, unlike the 12-hour staff session
// (worker/lib/sessions.ts), should behave like a normal e-commerce account.
const CUSTOMER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function createCustomerSession(
  db: Kysely<Database>,
  customerId: string,
  meta: { ip?: string; userAgent?: string },
): Promise<{ token: string; expiresAt: string }> {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + CUSTOMER_SESSION_TTL_MS).toISOString();
  await db
    .insertInto("customer_sessions")
    .values({
      id: token,
      customer_id: customerId,
      expires_at: expiresAt,
      ip_address: meta.ip ?? null,
      user_agent: meta.userAgent ?? null,
    })
    .execute();
  return { token, expiresAt };
}

export async function getSessionCustomer(db: Kysely<Database>, token: string): Promise<Customer | null> {
  const session = await db.selectFrom("customer_sessions").selectAll().where("id", "=", token).executeTakeFirst();
  if (!session) return null;
  if (new Date(session.expires_at).getTime() < Date.now()) {
    await db.deleteFrom("customer_sessions").where("id", "=", token).execute();
    return null;
  }
  const customer = await db.selectFrom("customers").selectAll().where("id", "=", session.customer_id).executeTakeFirst();
  if (!customer || !customer.active) return null;
  return customer;
}

export async function destroyCustomerSession(db: Kysely<Database>, token: string): Promise<void> {
  await db.deleteFrom("customer_sessions").where("id", "=", token).execute();
}
