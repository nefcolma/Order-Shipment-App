import type { Order } from "../db/types";
import { extractLastName } from "./nameParsing";

export function normalizeAddress(order: Pick<Order, "primary_street_address" | "city" | "state" | "zip">): string {
  const street = (order.primary_street_address ?? "").trim().toUpperCase().replace(/\s+/g, " ");
  const city = (order.city ?? "").trim().toUpperCase();
  const zip5 = (order.zip ?? "").trim().slice(0, 5);
  return `${street}|${city}|${order.state}|${zip5}`;
}

export interface GroupedOrder<T> {
  order: T;
  groupKey: string;
  groupSize: number;
  isCombined: boolean;
}

type GroupableOrder = Pick<
  Order,
  "shipping_recipient_source" | "beneficiary_last_name" | "purchaser_name" | "shipping_recipient_name" | "primary_street_address" | "city" | "state" | "zip"
>;

/**
 * Groups orders by (normalized delivery address + last name): confirmed
 * with the user that address alone isn't enough (would wrongly combine
 * unrelated people who happen to share an address) — two different orders
 * to the same household under the same family name ship together
 * ("Combined"); everything else ships alone ("Individual").
 */
export function groupOrdersForShipping<T extends GroupableOrder>(orders: T[]): GroupedOrder<T>[] {
  const groups = new Map<string, T[]>();
  for (const order of orders) {
    const key = `${normalizeAddress(order)}|${extractLastName(order)}`;
    const list = groups.get(key) ?? [];
    list.push(order);
    groups.set(key, list);
  }

  const result: GroupedOrder<T>[] = [];
  for (const [key, list] of groups) {
    for (const order of list) {
      result.push({ order, groupKey: key, groupSize: list.length, isCombined: list.length > 1 });
    }
  }
  return result;
}
