import type { Kysely } from "kysely";
import type { Database } from "../db/types";
import { chunk, runAtomicBatch } from "../db/batch";

/** Stores the prices found on invoices, writing only days that are new or changed. */
export async function saveUrnPrices(db: Kysely<Database>, d1: D1Database, prices: Map<string, number>): Promise<void> {
  if (prices.size === 0) return;
  const stored = new Map((await db.selectFrom("urn_prices").select(["ship_day", "price"]).execute()).map((r) => [r.ship_day, r.price]));
  const updated_at = new Date().toISOString();
  const queries = [...prices]
    .filter(([day, price]) => stored.get(day) !== price)
    .map(([ship_day, price]) =>
      db
        .insertInto("urn_prices")
        .values({ ship_day, price, updated_at })
        .onConflict((oc) => oc.column("ship_day").doUpdateSet({ price, updated_at }))
        .compile(),
    );
  for (const group of chunk(queries, 50)) await runAtomicBatch(d1, group);
}
