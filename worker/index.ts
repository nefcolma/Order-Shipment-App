import { Hono } from "hono";

export type Env = {
  DB: D1Database;
  FILES: R2Bucket;
  ASSETS: Fetcher;
};

const app = new Hono<{ Bindings: Env }>();

app.get("/api/health", (c) => c.json({ ok: true, time: new Date().toISOString() }));

export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;
