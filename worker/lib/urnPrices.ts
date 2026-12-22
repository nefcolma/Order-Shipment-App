/** The urn as billed: one invoice line whose text ends its order label with the ship date ("8477… - 12/01/2026"). */
export interface BilledUrnLine {
  text: string;
  quantity: number;
  unitPrice: number;
}

const ORDER_LABEL_DATE = /(?<!\d)\d{10,14}\s*-\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/;

/**
 * The urn price of each ship day: the price most urns of that day were billed at, so a free replacement or a
 * mistyped line can't change it. Lines without a date, or at $0, say nothing about the price.
 */
export function urnPriceByDay(lines: BilledUrnLine[]): Map<string, number> {
  const byDay = new Map<string, Map<number, number>>();
  for (const l of lines) {
    const m = ORDER_LABEL_DATE.exec(l.text);
    if (!m || l.unitPrice <= 0 || l.quantity <= 0) continue;
    const day = `${m[3]}-${m[1]!.padStart(2, "0")}-${m[2]!.padStart(2, "0")}`;
    const prices = byDay.get(day) ?? new Map<number, number>();
    prices.set(l.unitPrice, (prices.get(l.unitPrice) ?? 0) + l.quantity);
    byDay.set(day, prices);
  }
  return new Map([...byDay].map(([day, prices]) => [day, [...prices].sort((a, b) => b[1] - a[1])[0]![0]]));
}

/** Price lookup by ship day. A day that hasn't been billed yet takes the last billed price before it. */
export function priceLookup(rows: { ship_day: string; price: number }[]): (day: string) => number {
  const newestFirst = [...rows].sort((a, b) => b.ship_day.localeCompare(a.ship_day));
  const oldest = newestFirst.at(-1);
  if (!oldest) throw new Error("No urn price is stored.");
  return (day) => (newestFirst.find((r) => r.ship_day <= day) ?? oldest).price;
}
