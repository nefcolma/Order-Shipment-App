import type { Kysely } from "kysely";
import type { Database } from "../db/types";
import { upsertAnomaly, autoResolveIfOpen } from "./anomalies";
import { currentCentralDateKey, dateKeyInZone, CENTRAL_TZ } from "./centralTime";
import { isBusinessDay } from "./holidays";

// Centralized thresholds — spec calls for these to be admin-configurable
// eventually; for now they're constants in one place so they're easy to
// find and tune. See CLAUDE.md.
const OVERDUE_SHIP_QUEUE_DAYS = 2;
const REPORT_CUTOFF_HOUR_CENTRAL = 18; // 6pm
const UPLOAD_CUTOFF_HOUR_CENTRAL = 12; // noon
const VOLUME_DEVIATION_THRESHOLD = 0.5; // +/-50%
const MIN_BASELINE_DAYS = 5;
const RTS_RATE_MULTIPLIER = 2;
const MIN_RTS_SAMPLE = 10;

function currentHourInCentral(): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: CENTRAL_TZ, hour: "2-digit", hourCycle: "h23" }).formatToParts(
    new Date(),
  );
  return Number(parts.find((p) => p.type === "hour")?.value ?? "0");
}

export async function checkMissingDailyUpload(db: Kysely<Database>): Promise<void> {
  const todayKey = currentCentralDateKey();
  const findingScope = null;

  if (!isBusinessDay(todayKey) || currentHourInCentral() < UPLOAD_CUTOFF_HOUR_CENTRAL) {
    await autoResolveIfOpen(db, "MISSING_DAILY_UPLOAD", findingScope);
    return;
  }

  const uploadedToday = await db
    .selectFrom("import_batches")
    .select(({ fn }) => [fn.countAll<number>().as("count")])
    .where("import_mode", "=", "OPERATIONAL")
    .where("status", "in", ["IMPORTED", "IMPORTED_WITH_WARNINGS"])
    .where("uploaded_at", ">=", `${todayKey}T00:00:00.000Z`)
    .executeTakeFirst();

  if ((uploadedToday?.count ?? 0) > 0) {
    await autoResolveIfOpen(db, "MISSING_DAILY_UPLOAD", findingScope);
    return;
  }

  await upsertAnomaly(db, {
    findingType: "MISSING_DAILY_UPLOAD",
    scope: findingScope,
    severity: "HIGH",
    confidence: 1,
    title: "No CET file uploaded today",
    explanation: `Today (${todayKey}) is a business day and it's past ${UPLOAD_CUTOFF_HOUR_CENTRAL}:00 Central, but no operational CET file has been imported yet.`,
    evidence: { businessDate: todayKey },
    recommendedAction: "Upload today's CET file.",
    affectedRecordCount: 0,
    generatorType: "RULE",
  });
}

export async function checkOverdueShipments(db: Kysely<Database>): Promise<void> {
  const threshold = new Date(Date.now() - OVERDUE_SHIP_QUEUE_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const overdue = await db
    .selectFrom("orders")
    .select(["id", "contract_number", "queue_entered_at"])
    .where("order_status", "=", "READY_TO_SHIP")
    .where("active_shipping_batch_id", "is", null)
    .where("queue_entered_at", "<", threshold)
    .where("deleted_at", "is", null)
    .execute();

  const scope = null;
  if (overdue.length === 0) {
    await autoResolveIfOpen(db, "ORDERS_OVERDUE_FOR_SHIPMENT", scope);
    return;
  }

  await upsertAnomaly(db, {
    findingType: "ORDERS_OVERDUE_FOR_SHIPMENT",
    scope,
    severity: overdue.length > 10 ? "HIGH" : "MEDIUM",
    confidence: 1,
    title: `${overdue.length} order(s) ready to ship but not batched for over ${OVERDUE_SHIP_QUEUE_DAYS} days`,
    explanation: "These orders have been eligible to ship for longer than expected without being included in a shipping batch.",
    evidence: { orderIds: overdue.slice(0, 50).map((o) => o.id), contractNumbers: overdue.slice(0, 50).map((o) => o.contract_number) },
    recommendedAction: "Generate today's orders, or investigate why these are stuck.",
    affectedRecordCount: overdue.length,
    generatorType: "RULE",
  });
}

export async function checkInconsistentShipmentDates(db: Kysely<Database>): Promise<void> {
  const shipments = await db
    .selectFrom("shipments")
    .select(["id", "order_id", "label_created_at", "shipped_at", "delivered_at"])
    .where("delivered_at", "is not", null)
    .execute();

  for (const s of shipments) {
    const scope = s.id;
    const inconsistent =
      (s.shipped_at && s.delivered_at && s.delivered_at < s.shipped_at) ||
      (s.label_created_at && s.shipped_at && s.shipped_at < s.label_created_at);

    if (!inconsistent) {
      await autoResolveIfOpen(db, "SHIPMENT_DATES_INCONSISTENT", scope);
      continue;
    }

    await upsertAnomaly(db, {
      findingType: "SHIPMENT_DATES_INCONSISTENT",
      scope,
      severity: "LOW",
      confidence: 0.9,
      title: "Shipment has out-of-order dates",
      explanation: `Shipment ${s.id} (order ${s.order_id}) has label/ship/delivery timestamps that are out of chronological order.`,
      evidence: { labelCreatedAt: s.label_created_at, shippedAt: s.shipped_at, deliveredAt: s.delivered_at },
      recommendedAction: "Review the shipment's tracking history for a data or carrier reporting issue.",
      affectedRecordCount: 1,
      generatorType: "RULE",
    });
  }
}

export async function checkReportNotGeneratedOnTime(db: Kysely<Database>): Promise<void> {
  const todayKey = currentCentralDateKey();
  const scope = null;

  if (!isBusinessDay(todayKey) || currentHourInCentral() < REPORT_CUTOFF_HOUR_CENTRAL) {
    await autoResolveIfOpen(db, "REPORT_NOT_GENERATED_ON_TIME", scope);
    return;
  }

  const queueCount = await db
    .selectFrom("orders")
    .select(({ fn }) => [fn.countAll<number>().as("count")])
    .where("order_status", "=", "READY_TO_SHIP")
    .where("active_shipping_batch_id", "is", null)
    .where("deleted_at", "is", null)
    .executeTakeFirst();

  if ((queueCount?.count ?? 0) === 0) {
    await autoResolveIfOpen(db, "REPORT_NOT_GENERATED_ON_TIME", scope);
    return;
  }

  const batchToday = await db
    .selectFrom("shipping_batches")
    .select("id")
    .where("business_date", "=", todayKey)
    .where("status", "=", "COMPLETE")
    .executeTakeFirst();

  if (batchToday) {
    await autoResolveIfOpen(db, "REPORT_NOT_GENERATED_ON_TIME", scope);
    return;
  }

  await upsertAnomaly(db, {
    findingType: "REPORT_NOT_GENERATED_ON_TIME",
    scope,
    severity: "MEDIUM",
    confidence: 1,
    title: "Eligible orders waiting, but no batch generated today",
    explanation: `It's past ${REPORT_CUTOFF_HOUR_CENTRAL}:00 Central on a business day, there are orders ready to ship, but "Generate Today's Orders" hasn't been run yet today.`,
    evidence: { businessDate: todayKey, eligibleOrderCount: queueCount?.count ?? 0 },
    recommendedAction: "Generate today's shipping batch.",
    affectedRecordCount: queueCount?.count ?? 0,
    generatorType: "RULE",
  });
}

export async function checkRecentConflictingDuplicates(db: Kysely<Database>): Promise<void> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const issues = await db
    .selectFrom("import_issues")
    .select(["id", "contract_number", "import_batch_id"])
    .where("issue_code", "=", "CONFLICTING_DUPLICATE")
    .where("created_at", ">=", since)
    .where("resolved_at", "is", null)
    .execute();

  const scope = null;
  if (issues.length === 0) {
    await autoResolveIfOpen(db, "CONFLICTING_DUPLICATES_DETECTED", scope);
    return;
  }

  await upsertAnomaly(db, {
    findingType: "CONFLICTING_DUPLICATES_DETECTED",
    scope,
    severity: "MEDIUM",
    confidence: 1,
    title: `${issues.length} contract number(s) imported with conflicting duplicate data in the last 24h`,
    explanation: "The same Contract Number appeared more than once in an upload with different field values. The first occurrence was kept.",
    evidence: { issueIds: issues.map((i) => i.id), contractNumbers: issues.map((i) => i.contract_number) },
    recommendedAction: "Review the affected import batch(es) and confirm which values are correct.",
    affectedRecordCount: issues.length,
    generatorType: "RULE",
  });
}

// --- Layer 2: statistical -------------------------------------------------

export async function checkUnusualDailyVolume(db: Kysely<Database>): Promise<void> {
  const todayKey = currentCentralDateKey();
  const scope = null;
  if (!isBusinessDay(todayKey)) {
    await autoResolveIfOpen(db, "UNUSUAL_DAILY_VOLUME", scope);
    return;
  }

  const todayCount = await db
    .selectFrom("import_batches")
    .select(({ fn }) => [fn.sum<number>("imported_rows").as("total")])
    .where("import_mode", "=", "OPERATIONAL")
    .where("uploaded_at", ">=", `${todayKey}T00:00:00.000Z`)
    .executeTakeFirst();
  const today = Number(todayCount?.total ?? 0);
  if (today === 0) return; // MISSING_DAILY_UPLOAD covers this case instead

  const history = await db
    .selectFrom("import_batches")
    .select(["uploaded_at", "imported_rows"])
    .where("import_mode", "=", "OPERATIONAL")
    .where("uploaded_at", "<", `${todayKey}T00:00:00.000Z`)
    .orderBy("uploaded_at", "desc")
    .limit(500)
    .execute();

  const byDay = new Map<string, number>();
  for (const row of history) {
    const key = dateKeyInZone(new Date(row.uploaded_at), CENTRAL_TZ);
    if (!isBusinessDay(key)) continue;
    byDay.set(key, (byDay.get(key) ?? 0) + row.imported_rows);
  }

  const recentDays = [...byDay.values()].slice(0, 14);
  if (recentDays.length < MIN_BASELINE_DAYS) {
    await autoResolveIfOpen(db, "UNUSUAL_DAILY_VOLUME", scope);
    return; // not enough history yet to have a meaningful baseline
  }

  const average = recentDays.reduce((sum, n) => sum + n, 0) / recentDays.length;
  const deviation = average === 0 ? 0 : Math.abs(today - average) / average;

  if (deviation < VOLUME_DEVIATION_THRESHOLD) {
    await autoResolveIfOpen(db, "UNUSUAL_DAILY_VOLUME", scope);
    return;
  }

  await upsertAnomaly(db, {
    findingType: "UNUSUAL_DAILY_VOLUME",
    scope,
    severity: "LOW",
    confidence: Math.min(0.95, deviation),
    title: `Today's import volume is ${today > average ? "unusually high" : "unusually low"}`,
    explanation: `Today's imported row count (${today}) deviates from the ${recentDays.length}-business-day average (${average.toFixed(1)}) by ${(deviation * 100).toFixed(0)}%.`,
    evidence: { today, average, sampleDays: recentDays.length },
    recommendedAction: "Confirm today's CET file is complete and correctly formatted.",
    affectedRecordCount: today,
    generatorType: "STATISTICAL",
  });
}

export async function checkHighReturnToSenderRate(db: Kysely<Database>): Promise<void> {
  const now = Date.now();
  const windowStart = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
  const baselineStart = new Date(now - 60 * 24 * 60 * 60 * 1000).toISOString();
  const scope = null;

  const recent = await db
    .selectFrom("shipments")
    .select(({ fn }) => [
      fn.countAll<number>().as("total"),
      fn.sum<number>("return_to_sender").as("rts"),
    ])
    .where("created_at", ">=", windowStart)
    .executeTakeFirst();

  const baseline = await db
    .selectFrom("shipments")
    .select(({ fn }) => [
      fn.countAll<number>().as("total"),
      fn.sum<number>("return_to_sender").as("rts"),
    ])
    .where("created_at", ">=", baselineStart)
    .where("created_at", "<", windowStart)
    .executeTakeFirst();

  const recentTotal = recent?.total ?? 0;
  const baselineTotal = baseline?.total ?? 0;
  if (recentTotal < MIN_RTS_SAMPLE || baselineTotal < MIN_RTS_SAMPLE) {
    await autoResolveIfOpen(db, "HIGH_RETURN_TO_SENDER_RATE", scope);
    return; // not enough shipments yet for a meaningful rate comparison
  }

  const recentRate = (recent?.rts ?? 0) / recentTotal;
  const baselineRate = (baseline?.rts ?? 0) / baselineTotal;

  if (baselineRate === 0 || recentRate < baselineRate * RTS_RATE_MULTIPLIER) {
    await autoResolveIfOpen(db, "HIGH_RETURN_TO_SENDER_RATE", scope);
    return;
  }

  await upsertAnomaly(db, {
    findingType: "HIGH_RETURN_TO_SENDER_RATE",
    scope,
    severity: "MEDIUM",
    confidence: 0.8,
    title: "Return-to-sender rate is higher than usual",
    explanation: `${(recentRate * 100).toFixed(1)}% of shipments in the last 30 days were returned to sender, vs. a ${(baselineRate * 100).toFixed(1)}% baseline in the prior 30 days.`,
    evidence: { recentRate, baselineRate, recentTotal, baselineTotal },
    recommendedAction: "Check for an address-quality issue, a carrier problem, or a specific state/region driving the increase.",
    affectedRecordCount: recent?.rts ?? 0,
    generatorType: "STATISTICAL",
  });
}

export async function runAllAnomalyRules(db: Kysely<Database>): Promise<void> {
  await checkMissingDailyUpload(db);
  await checkOverdueShipments(db);
  await checkInconsistentShipmentDates(db);
  await checkReportNotGeneratedOnTime(db);
  await checkRecentConflictingDuplicates(db);
  await checkUnusualDailyVolume(db);
  await checkHighReturnToSenderRate(db);
}
