import { dateKeyInZone } from "./centralTime";

/**
 * "Smart Monthly Numbers" (2026-12-22): urns shipped per month / quarter / state,
 * the figures the Smart rebates are decided with. It replaces the summary sheet of
 * the owner's workbook, and counts the way that sheet does:
 * - one per urn, so "2 URNS" is 2 and a book-only package is 0;
 * - by the day the package was processed (shipments.label_created_at);
 * - re-sends count, and so do packages that later came back.
 *
 * The app's own history is incomplete before late 2026 (January alone is ~500
 * shipments short), which would flip the rebate result of Q1. So the days up to
 * `baselineThrough` come from the workbook (smart_monthly_baseline, counts only)
 * and the app counts from the day after.
 */
export type Category = "SMART" | "LEGACY";
export type Grouping = "COMBINED" | "INDIVIDUAL";

export interface CountRow {
  /** YYYY-MM */
  month: string;
  state: string;
  category: Category;
  grouping: Grouping;
  urns: number;
  /** What the urn was billed at when it shipped (worker/lib/urnPrices.ts). */
  urnPrice: number;
}

/** The rebate is this share of the urn sales of a quarter that reaches the threshold; otherwise there is none. */
export const REBATE_RATE = 0.16;

const NUMBER_OF_URNS = /\b(\d{1,2})\s*(?:[a-z]+\s+)?urns?\b/i;
const NOT_AN_URN = /book|libro|medallion|medallón/i;
const DO_NOT_SHIP_URN = /do not ship (?:the |an |any )?urns?\b/i;

/** How many urns a package holds, read from its Remarks (there is no structured item field). */
export function urnCount(remarks: string | null): number {
  if (!remarks) return 1;
  if (DO_NOT_SHIP_URN.test(remarks)) return 0;
  const n = NUMBER_OF_URNS.exec(remarks);
  if (n) return Number(n[1]);
  // The guidebook goes with every urn, so naming it says nothing about the contents.
  return NOT_AN_URN.test(remarks.replace(/guide\s*books?/gi, "")) ? 0 : 1;
}

/**
 * The calendar day a shipment counts for. Rows loaded from the Masterlist hold a
 * bare date as 00:00 UTC, which is the evening before in Central time — for those
 * the written date is the right one.
 */
export function shipDay(iso: string): string {
  return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : dateKeyInZone(new Date(iso));
}

export interface MonthNumbers {
  month: string;
  total: number;
  combined: number;
  individual: number;
  legacyCombined: number;
  legacyIndividual: number;
  smartCombined: number;
  smartIndividual: number;
}

export interface QuarterNumbers {
  quarter: 1 | 2 | 3 | 4;
  total: number;
  overUnder: number;
  status: "CLOSED" | "IN_PROGRESS" | "NOT_STARTED";
  /** Every price billed in the quarter, lowest first (two when the price went up during it). */
  prices: number[];
  /** Urns × the price each was billed at. */
  urnSales: number;
  /** 16% of urnSales, whether or not the threshold is reached. */
  rebateIfReached: number;
  /** What is actually due: zero until the quarter reaches the threshold. */
  rebate: number;
}

export interface SmartMonthlyReport {
  months: MonthNumbers[];
  quarters: QuarterNumbers[];
  states: { state: string; months: number[]; total: number }[];
  total: number;
  rebateTotal: number;
}

export function monthKeys(year: number): string[] {
  return Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`);
}

export function buildSmartMonthlyReport(year: number, rows: CountRow[], threshold: number, todayKey: string): SmartMonthlyReport {
  const keys = monthKeys(year);
  const months: MonthNumbers[] = keys.map((month) => ({
    month,
    total: 0,
    combined: 0,
    individual: 0,
    legacyCombined: 0,
    legacyIndividual: 0,
    smartCombined: 0,
    smartIndividual: 0,
  }));
  const states = new Map<string, number[]>();
  // In cents, so thousands of urns add up exactly.
  const salesCents = [0, 0, 0, 0];
  const prices = [0, 1, 2, 3].map(() => new Set<number>());

  for (const r of rows) {
    const i = keys.indexOf(r.month);
    if (i < 0 || r.urns === 0) continue;
    const m = months[i]!;
    const combined = r.grouping === "COMBINED";
    m.total += r.urns;
    const q = Math.floor(i / 3);
    salesCents[q]! += r.urns * Math.round(r.urnPrice * 100);
    prices[q]!.add(r.urnPrice);
    m[combined ? "combined" : "individual"] += r.urns;
    if (r.category === "LEGACY") m[combined ? "legacyCombined" : "legacyIndividual"] += r.urns;
    else m[combined ? "smartCombined" : "smartIndividual"] += r.urns;
    const perMonth = states.get(r.state) ?? Array<number>(12).fill(0);
    perMonth[i]! += r.urns;
    states.set(r.state, perMonth);
  }

  const thisMonth = todayKey.slice(0, 7);
  const quarters = ([1, 2, 3, 4] as const).map((quarter): QuarterNumbers => {
    const first = (quarter - 1) * 3;
    const total = months.slice(first, first + 3).reduce((sum, m) => sum + m.total, 0);
    const status = thisMonth < keys[first]! ? "NOT_STARTED" : thisMonth > keys[first + 2]! ? "CLOSED" : "IN_PROGRESS";
    const cents = salesCents[quarter - 1]!;
    const rebateIfReached = Math.round(cents * REBATE_RATE) / 100;
    return {
      quarter,
      total,
      overUnder: total - threshold,
      status,
      prices: [...prices[quarter - 1]!].sort((a, b) => a - b),
      urnSales: cents / 100,
      rebateIfReached,
      rebate: total >= threshold ? rebateIfReached : 0,
    };
  });

  return {
    months,
    quarters,
    states: [...states]
      .map(([state, perMonth]) => ({ state, months: perMonth, total: perMonth.reduce((a, b) => a + b, 0) }))
      .sort((a, b) => a.state.localeCompare(b.state)),
    total: months.reduce((sum, m) => sum + m.total, 0),
    rebateTotal: Math.round(quarters.reduce((sum, q) => sum + q.rebate * 100, 0)) / 100,
  };
}
