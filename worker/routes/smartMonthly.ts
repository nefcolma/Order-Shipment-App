import { Hono, type Context } from "hono";
import type { Kysely } from "kysely";
import { getDb } from "../db/client";
import type { Database } from "../db/types";
import { recordAudit } from "../lib/audit";
import { currentCentralDateKey } from "../lib/centralTime";
import { buildMultiSheetXls } from "../lib/reportEngine";
import { groupOrdersForShipping } from "../lib/shipmentGrouping";
import { buildSmartMonthlyReport, monthKeys, REBATE_RATE, shipDay, urnCount, type CountRow } from "../lib/smartMonthly";
import { priceLookup } from "../lib/urnPrices";
import { requireAuth, requireBillingAccess, requireRole, type AppEnv } from "../middleware/auth";

/**
 * Smart Monthly Numbers (see worker/lib/smartMonthly.ts): the figures behind the rebates. Admins and the
 * Billing profile can read and export it; only an Admin can change the threshold.
 */
export const smartMonthlyRoutes = new Hono<AppEnv>();
smartMonthlyRoutes.use("*", requireAuth, requireBillingAccess);

const FIRST_YEAR = 2026;
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

type AppRow = Omit<CountRow, "urnPrice"> & { day: string };

/** Every urn the app has as shipped, one row per shipment, with the day it counts for. */
async function loadAppCounts(db: Kysely<Database>, year: number): Promise<AppRow[]> {
  const rows = await db
    .selectFrom("shipments as s")
    .innerJoin("orders as o", "o.id", "s.order_id")
    .select([
      "s.label_created_at",
      "s.shipped_at",
      "s.remarks as shipment_remarks",
      "o.id as order_id",
      "o.category",
      "o.combined_override",
      "o.special_comments",
      "o.beneficiary_last_name",
      "o.shipping_recipient_source",
      "o.purchaser_name",
      "o.shipping_recipient_name",
      "o.primary_street_address",
      "o.city",
      "o.state",
      "o.zip",
      "o.sale_date",
      "o.sale_entry_date",
    ])
    .where("o.deleted_at", "is", null)
    .execute();

  // Pairs are decided over every shipped order, like the Shipped tab — an order with a re-send is still one order.
  const orders = [...new Map(rows.map((r) => [r.order_id, r])).values()];
  const combined = new Set<string>();
  for (const category of ["SMART", "LEGACY"] as const) {
    for (const g of groupOrdersForShipping(orders.filter((r) => r.category === category))) {
      if (g.isCombined) combined.add(g.order.order_id);
    }
  }

  const out: AppRow[] = [];
  for (const r of rows) {
    const at = r.label_created_at ?? r.shipped_at;
    if (!at) continue;
    const day = shipDay(at);
    if (!day.startsWith(`${year}-`)) continue;
    const isCombined = r.combined_override ? r.combined_override === "COMBINED" : combined.has(r.order_id);
    out.push({
      day,
      month: day.slice(0, 7),
      state: r.state,
      category: r.category === "LEGACY" ? "LEGACY" : "SMART",
      grouping: isCombined ? "COMBINED" : "INDIVIDUAL",
      urns: urnCount(r.shipment_remarks ?? r.special_comments),
    });
  }
  return out;
}

async function buildPayload(db: Kysely<Database>, year: number) {
  const today = currentCentralDateKey();
  const [settings, baselineRows, app, prices] = await Promise.all([
    db.selectFrom("smart_rebate_years").selectAll().where("year", "<=", year).orderBy("year", "desc").limit(1).executeTakeFirst(),
    db.selectFrom("smart_monthly_baseline").selectAll().where("month", ">=", `${year}-01`).where("month", "<=", `${year}-12`).execute(),
    loadAppCounts(db, year),
    db.selectFrom("urn_prices").select(["ship_day", "price"]).execute(),
  ]);
  const baseline: CountRow[] = baselineRows.map(({ urn_price, ...r }) => ({ ...r, urnPrice: urn_price }));
  if (!settings) throw new Error(`No rebate threshold is stored for ${year} or any earlier year.`);

  const baselineThrough = settings.year === year ? settings.baseline_through : null;
  const priceOn = priceLookup(prices);
  const live = (baselineThrough ? app.filter((r) => r.day > baselineThrough) : app).map((r) => ({ ...r, urnPrice: priceOn(r.day) }));
  const counted: CountRow[] = baselineThrough ? [...baseline, ...live] : live;
  // Urns shipped after the last billed day use that day's price until their invoice exists.
  const pricedThrough = prices.reduce((last, p) => (p.ship_day > last ? p.ship_day : last), "");
  const provisionalPrice = live.some((r) => r.urns > 0 && r.day > pricedThrough) ? { after: pricedThrough, price: priceOn(today) } : null;
  const report = buildSmartMonthlyReport(year, counted, settings.quarterly_threshold, today);

  // For the days that come from the spreadsheet, what the app itself has — so the two can be checked against each other.
  const sum = (rows: Pick<CountRow, "month" | "urns">[], month: string) => rows.reduce((n, r) => (r.month === month ? n + r.urns : n), 0);
  const comparison = baselineThrough
    ? monthKeys(year)
        .filter((month) => month <= baselineThrough.slice(0, 7))
        .map((month) => {
          const spreadsheet = sum(baseline, month);
          const inApp = sum(app.filter((r) => r.day <= baselineThrough), month);
          return { month, spreadsheet, app: inApp, difference: inApp - spreadsheet };
        })
    : [];

  const lastYear = Math.max(FIRST_YEAR, Number(today.slice(0, 4)));
  return {
    year,
    years: Array.from({ length: lastYear - FIRST_YEAR + 1 }, (_, i) => lastYear - i),
    threshold: settings.quarterly_threshold,
    /** Set when this year has no threshold of its own and uses an earlier year's. */
    thresholdFromYear: settings.year === year ? null : settings.year,
    baselineThrough,
    rebateRate: REBATE_RATE,
    provisionalPrice,
    ...report,
    comparison,
  };
}

/** `?year=`, defaulting to the current one; null when it isn't a year this report covers. */
function readYear(c: Context<AppEnv>): number | null {
  const current = Number(currentCentralDateKey().slice(0, 4));
  const raw = c.req.query("year");
  if (!raw) return Math.max(FIRST_YEAR, current);
  const year = /^\d{4}$/.test(raw) ? Number(raw) : NaN;
  return year >= FIRST_YEAR && year <= Math.max(FIRST_YEAR, current) ? year : null;
}

smartMonthlyRoutes.get("/", async (c) => {
  const year = readYear(c);
  if (year === null) return c.json({ error: "INVALID_INPUT", message: "That year is not available." }, 400);
  return c.json(await buildPayload(getDb(c.env.DB), year));
});

smartMonthlyRoutes.get("/export", async (c) => {
  const year = readYear(c);
  if (year === null) return c.json({ error: "INVALID_INPUT", message: "That year is not available." }, 400);
  const db = getDb(c.env.DB);
  const p = await buildPayload(db, year);

  const summary: unknown[][] = [
    [`Urns shipped per month ${year}`],
    ["Quarterly threshold for rebate", p.threshold],
    [],
    ["Quarter", "Total", "Over / (Under)", "Status", "Urn Price", "Urn Sales", `Rebate (${REBATE_RATE * 100}%)`],
    ...p.quarters.map((q) => [
      `Q${q.quarter}`,
      q.total,
      q.status === "NOT_STARTED" ? "" : q.overUnder,
      q.status === "CLOSED" ? "Closed" : q.status === "IN_PROGRESS" ? "In progress" : "Not started",
      q.prices.length === 1 ? q.prices[0] : q.prices.map((n) => n.toFixed(2)).join(" / "),
      q.status === "NOT_STARTED" ? "" : q.urnSales,
      q.status === "NOT_STARTED" ? "" : q.rebate,
    ]),
    ["Total", p.total, "", "", "", "", p.rebateTotal],
    [],
    ["Month", "Total", "Combined", "Individual", "Legacy Combined", "Legacy Individual", "Smart Combined", "Smart Individual"],
    ...p.months.map((m, i) => [
      MONTH_NAMES[i],
      m.total,
      m.combined,
      m.individual,
      m.legacyCombined,
      m.legacyIndividual,
      m.smartCombined,
      m.smartIndividual,
    ]),
    [
      "Total",
      p.total,
      ...(["combined", "individual", "legacyCombined", "legacyIndividual", "smartCombined", "smartIndividual"] as const).map((k) =>
        p.months.reduce((n, m) => n + m[k], 0),
      ),
    ],
  ];
  const byState: unknown[][] = [
    ["State", ...MONTH_NAMES.map((m) => m.slice(0, 3)), "Total"],
    ...p.states.map((s) => [s.state, ...s.months, s.total]),
    ["Total", ...p.months.map((m) => m.total), p.total],
  ];

  await recordAudit(db, {
    userId: c.get("user").id,
    action: "SMART_MONTHLY_NUMBERS_EXPORTED",
    entityType: "SMART_MONTHLY",
    entityId: String(year),
    reason: `Exported the ${year} Smart Monthly Numbers to Excel.`,
    correlationId: c.get("correlationId"),
  });
  return new Response(
    buildMultiSheetXls([
      { name: "Summary", rows: summary },
      { name: "By State", rows: byState },
    ]),
    {
      headers: {
        "Content-Type": "application/vnd.ms-excel",
        "Content-Disposition": `attachment; filename="Smart_Monthly_Numbers_${year}.xls"`,
      },
    },
  );
});

smartMonthlyRoutes.patch("/threshold", requireRole("ADMIN"), async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { year?: unknown; threshold?: unknown };
  const lastYear = Math.max(FIRST_YEAR, Number(currentCentralDateKey().slice(0, 4)));
  const { year, threshold } = body;
  if (typeof year !== "number" || !Number.isInteger(year) || year < FIRST_YEAR || year > lastYear) {
    return c.json({ error: "INVALID_INPUT", message: "That year is not available." }, 400);
  }
  if (typeof threshold !== "number" || !Number.isInteger(threshold) || threshold < 1 || threshold > 1_000_000) {
    return c.json({ error: "INVALID_INPUT", message: "Enter the threshold as a whole number of urns." }, 400);
  }

  const db = getDb(c.env.DB);
  const before = await db.selectFrom("smart_rebate_years").selectAll().where("year", "=", year).executeTakeFirst();
  const updated = { quarterly_threshold: threshold, updated_at: new Date().toISOString(), updated_by: c.get("user").id };
  await db
    .insertInto("smart_rebate_years")
    .values({ year, baseline_through: null, ...updated })
    .onConflict((oc) => oc.column("year").doUpdateSet(updated))
    .execute();
  await recordAudit(db, {
    userId: c.get("user").id,
    action: "SMART_REBATE_THRESHOLD_CHANGED",
    entityType: "SMART_MONTHLY",
    entityId: String(year),
    previousValues: before ? { quarterly_threshold: before.quarterly_threshold } : null,
    newValues: { quarterly_threshold: threshold },
    reason: `Quarterly rebate threshold for ${year} set to ${threshold}.`,
    correlationId: c.get("correlationId"),
  });
  return c.json({ ok: true });
});
