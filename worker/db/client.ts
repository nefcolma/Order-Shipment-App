import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import type { Database } from "./types";

let cached: { d1: D1Database; db: Kysely<Database> } | undefined;

export function getDb(d1: D1Database): Kysely<Database> {
  if (cached && cached.d1 === d1) return cached.db;
  const db = new Kysely<Database>({ dialect: new D1Dialect({ database: d1 }) });
  cached = { d1, db };
  return db;
}
