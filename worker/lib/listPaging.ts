import { AT_RE, FOR_SHIPPING_MAX_PAGE_SIZE, FOR_SHIPPING_PAGE_SIZE, ID_RE } from "./forShippingPaging";

/**
 * Paging for the Shipped and Removed/Cancelled lists (2026-10-30). They load exactly like For Shipping (see
 * worker/lib/forShippingPaging.ts): a page of 200 rows at a time as the person scrolls, at most 1,000 in one request
 * (used to reload as many rows as are on screen after an edit), continued with a cursor — never an OFFSET, so a row
 * that leaves the list between two pages (restored, returned, deleted) can't make the next page skip one.
 *
 * Before this, Shipped stopped at 500 rows (3,000 with a date range or Invoice filter) and Removed/Cancelled at 500 per
 * source, so anything past that never reached the screen.
 */
export const LIST_PAGE_SIZE = FOR_SHIPPING_PAGE_SIZE;
export const LIST_MAX_PAGE_SIZE = FOR_SHIPPING_MAX_PAGE_SIZE;

export type ListPaging<C> = { limit: number; cursor: C | null } | { error: string };

/** Reads `?limit=` (default 200, at most 1000) and `?cursor=` from a request's query values. */
export function parseListPaging<C>(query: { limit?: string; cursor?: string }, decodeCursor: (raw: string) => C | null): ListPaging<C> {
  let limit = LIST_PAGE_SIZE;
  if (query.limit !== undefined && query.limit !== "") {
    const n = Number(query.limit);
    if (!Number.isInteger(n) || n < 1) return { error: "limit must be a positive whole number." };
    limit = Math.min(n, LIST_MAX_PAGE_SIZE);
  }
  let cursor: C | null = null;
  if (query.cursor !== undefined && query.cursor !== "") {
    cursor = decodeCursor(query.cursor);
    if (!cursor) return { error: "cursor is not valid." };
  }
  return { limit, cursor };
}

// ---------------------------------------------------------------------------------------------------------------
// Shipped: newest Processed Date first, then newest shipment id first.
// ---------------------------------------------------------------------------------------------------------------

/**
 * Where the previous Shipped page ended. `at` is that shipment's Processed Date (`label_created_at`), which CAN be
 * empty for a shipment recorded without one — such shipments sort last, so the cursor says so (`at: null`).
 * The id is the tie-break: whole batches share one timestamp (a bulk "mark as shipped" stamps them all the same).
 */
export interface ShippedCursor {
  at: string | null;
  id: string;
}

export function encodeShippedCursor(row: { label_created_at: string | null; shipmentId: string }): string {
  return `${row.label_created_at ?? ""}|${row.shipmentId}`;
}

export function decodeShippedCursor(raw: string): ShippedCursor | null {
  const split = raw.lastIndexOf("|");
  if (split < 0) return null;
  const at = raw.slice(0, split);
  const id = raw.slice(split + 1);
  if (!ID_RE.test(id)) return null;
  if (at === "") return { at: null, id };
  return AT_RE.test(at) ? { at, id } : null;
}

export function parseShippedPaging(query: { limit?: string; cursor?: string }): ListPaging<ShippedCursor> {
  return parseListPaging(query, decodeShippedCursor);
}

// ---------------------------------------------------------------------------------------------------------------
// Removed/Cancelled: three sources shown one after the other, newest event first inside each.
// ---------------------------------------------------------------------------------------------------------------

/**
 * The list is the concatenation of three sources — orders whose status is CANCELED (rank 0), orders with a returned
 * shipment (rank 1) and orders cancelled with the Cancel button (rank 2) — each newest event first. An order in two
 * of them (CANCELED and returned) appears once, at the first. The key below is a row's place in that order.
 */
export interface RemovedCancelledKey {
  rank: number;
  /** When the event that put the order here happened — what "newest first" sorts by. Never empty. */
  at: string;
  id: string;
}

export function compareRemovedCancelledKeys(a: RemovedCancelledKey, b: RemovedCancelledKey): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.at !== b.at) return a.at > b.at ? -1 : 1; // newest first
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function encodeRemovedCancelledCursor(key: RemovedCancelledKey): string {
  return `${key.rank}|${key.at}|${key.id}`;
}

export function decodeRemovedCancelledCursor(raw: string): RemovedCancelledKey | null {
  const first = raw.indexOf("|");
  const last = raw.lastIndexOf("|");
  if (first <= 0 || last <= first) return null;
  const rank = Number(raw.slice(0, first));
  const at = raw.slice(first + 1, last);
  const id = raw.slice(last + 1);
  if (!Number.isInteger(rank) || rank < 0 || rank > 2) return null;
  if (!AT_RE.test(at) || !ID_RE.test(id)) return null;
  return { rank, at, id };
}

export function parseRemovedCancelledPaging(query: { limit?: string; cursor?: string }): ListPaging<RemovedCancelledKey> {
  return parseListPaging(query, decodeRemovedCancelledCursor);
}

/**
 * The page that follows `cursor` in an already-sorted list (sorted by compareRemovedCancelledKeys), and whether more
 * rows come after it. A row that disappeared since the previous page (restored, say) changes nothing: the cursor is a
 * position, not a row, so everything that sorts after it is still found.
 */
export function pageAfterKey<T>(
  sorted: T[],
  keyOf: (item: T) => RemovedCancelledKey,
  cursor: RemovedCancelledKey | null,
  limit: number,
): { page: T[]; hasMore: boolean } {
  const rest = cursor ? sorted.filter((item) => compareRemovedCancelledKeys(keyOf(item), cursor) > 0) : sorted;
  return { page: rest.slice(0, limit), hasMore: rest.length > limit };
}
