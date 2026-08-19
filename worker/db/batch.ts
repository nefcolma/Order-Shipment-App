import type { CompiledQuery } from "kysely";

/**
 * kysely-d1's own .transaction()/.beginTransaction() throws
 * "Transactions are not supported yet." (checked directly in
 * node_modules/kysely-d1/dist/index.js) — so anywhere the spec requires an
 * atomic multi-statement commit, we build the statements with Kysely for
 * type safety (via .compile(), which never touches the DB) and execute them
 * through D1's own native `env.DB.batch()`, which Cloudflare documents as a
 * true atomic transaction ("all succeed or all fail").
 */
export async function runAtomicBatch(d1: D1Database, compiledQueries: CompiledQuery[]): Promise<D1Result[]> {
  if (compiledQueries.length === 0) return [];
  const statements = compiledQueries.map((q) => d1.prepare(q.sql).bind(...q.parameters));
  // batch() itself rejects if any statement fails (per current
  // @cloudflare/workers-types, D1Result["success"] is typed as literal
  // `true` — there is no mixed-success return shape to check for), so a
  // thrown/rejected promise is the only failure signal to handle here.
  return await d1.batch(statements);
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
