import { Hono } from "hono";
import type { Kysely } from "kysely";
import { getDb } from "../db/client";
import { currentCentralDateKey } from "../lib/centralTime";
import { requireAuth, type AppEnv } from "../middleware/auth";
import type { Database } from "../db/types";

export const dashboardRoutes = new Hono<AppEnv>();
dashboardRoutes.use("*", requireAuth);

const PENDING_STATUSES = ["ON_HOLD", "READY_TO_SHIP", "BATCHED", "LABEL_CREATED"] as const;
const SHIPPED_STATUSES = ["IN_TRANSIT", "DELIVERED", "DELIVERY_EXCEPTION", "ADDRESS_CHANGE_REQUIRED", "RETURN_TO_SENDER"] as const;

// Extracted so the read-only Smart Access realm (worker/routes/smartAccess.ts)
// can show the exact same Home data staff see, without duplicating this
// query logic in a second place where it could silently drift out of sync
// (the same bug class that hit the EasyPost auto-link candidate queries).
export async function buildDashboardPayload(db: Kysely<Database>) {
  const todayKey = currentCentralDateKey();
  const yearStart = `${todayKey.slice(0, 4)}-01-01T00:00:00.000Z`;

  // Area 1: orders received but not shipped (spec §10.1). Includes
  // HISTORICAL_BACKFILL orders (the Masterlist Backfill importer) as well
  // as OPERATIONAL ones — these are real, currently-actionable orders
  // (mostly READY_TO_SHIP) regardless of which import path brought them
  // in, and excluding them here made this card silently undercount by
  // hundreds of real orders once the backfill landed (caught 2026-08-26).
  const notShippedRows = await db
    .selectFrom("orders")
    .select(["order_status", "created_at"])
    .where("import_mode", "in", ["OPERATIONAL", "HISTORICAL_BACKFILL"])
    .where("order_status", "in", [...PENDING_STATUSES])
    .execute();

  const notShippedByStatus: Record<string, number> = {};
  let oldestAgeDays: number | null = null;
  for (const r of notShippedRows) {
    notShippedByStatus[r.order_status] = (notShippedByStatus[r.order_status] ?? 0) + 1;
    const ageDays = Math.floor((Date.now() - new Date(r.created_at).getTime()) / 86_400_000);
    if (oldestAgeDays === null || ageDays > oldestAgeDays) oldestAgeDays = ageDays;
  }

  // Area 2: orders shipped year to date (spec §10.2). Left OPERATIONAL-only
  // deliberately (unlike Areas 1 and 3 below) — this tracks the live
  // day-to-day shipping process, and in practice the Masterlist Backfill's
  // shipment rows don't populate shipped_at at all (only label_created_at/
  // tracking_number/normalized_status), so widening this filter wouldn't
  // change anything today regardless.
  const shippedYtdRows = await db
    .selectFrom("shipments")
    .innerJoin("orders", "orders.id", "shipments.order_id")
    .select(["shipments.shipped_at"])
    .where("shipments.shipped_at", ">=", yearStart)
    .where("orders.import_mode", "=", "OPERATIONAL")
    .execute();

  const monthlyTrend: Record<string, number> = {};
  for (const r of shippedYtdRows) {
    if (!r.shipped_at) continue;
    const month = r.shipped_at.slice(0, 7);
    monthlyTrend[month] = (monthlyTrend[month] ?? 0) + 1;
  }

  // Area 3: state breakdown (spec §10.3). Same reasoning as Area 1 above —
  // includes HISTORICAL_BACKFILL orders too, since excluding them left 23
  // of the 30 real states in production entirely missing from this
  // breakdown (only the 7 states with OPERATIONAL orders showed up).
  const stateRows = await db
    .selectFrom("orders")
    .select(["state", "order_status"])
    .where("import_mode", "in", ["OPERATIONAL", "HISTORICAL_BACKFILL"])
    .execute();

  const byState: Record<string, { received: number; pending: number; shipped: number }> = {};
  for (const r of stateRows) {
    byState[r.state] ??= { received: 0, pending: 0, shipped: 0 };
    const bucket = byState[r.state]!;
    bucket.received += 1;
    if ((PENDING_STATUSES as readonly string[]).includes(r.order_status)) bucket.pending += 1;
    else if ((SHIPPED_STATUSES as readonly string[]).includes(r.order_status)) bucket.shipped += 1;
  }

  // Area 4: top 5 possible errors (spec §10.4) — never invent findings; if
  // fewer than 5 valid OPEN anomalies exist, show fewer.
  const topAnomalies = await db
    .selectFrom("anomalies")
    .selectAll()
    .where("status", "=", "OPEN")
    .orderBy("severity", "desc")
    .orderBy("last_detected_at", "desc")
    .limit(5)
    .execute();

  // Data freshness (spec §9)
  const [lastCetUpload, jobRuns] = await Promise.all([
    db
      .selectFrom("import_batches")
      .select("uploaded_at")
      .where("import_mode", "=", "OPERATIONAL")
      .orderBy("uploaded_at", "desc")
      .executeTakeFirst(),
    db.selectFrom("job_runs").selectAll().execute(),
  ]);

  // Supports the manual tracking-number-entry workflow (Shipments
  // Dashboard's Shipped tab) — surfaces how many shipments still need one.
  const awaitingTrackingNumber = await db
    .selectFrom("shipments")
    .select(({ fn }) => fn.countAll<number>().as("count"))
    .where("tracking_number", "is", null)
    .executeTakeFirst();

  return {
    receivedNotShipped: {
      total: notShippedRows.length,
      oldestAgeDays,
      byStatus: notShippedByStatus,
    },
    shippedYtd: {
      total: shippedYtdRows.length,
      monthlyTrend,
    },
    stateBreakdown: byState,
    topAnomalies,
    awaitingTrackingNumber: awaitingTrackingNumber?.count ?? 0,
    dataFreshness: {
      lastCetUpload: lastCetUpload?.uploaded_at ?? null,
      jobs: jobRuns,
    },
  };
}

dashboardRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  return c.json(await buildDashboardPayload(db));
});
