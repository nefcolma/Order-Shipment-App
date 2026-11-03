/**
 * Paging for the For Shipping list (2026-10-30). The tab used to stop at 500 rows while its own header said
 * "Total: 619"; it now loads in pages as the person scrolls, so every order can be reached.
 *
 * The list is ordered by Expected Ship Date and then by order id — the id breaks ties between orders that
 * share a date (very common: a whole batch is due the same day), which makes the order fully deterministic.
 * Paging is by KEYSET (a cursor = the date + id of the last row already sent), not by OFFSET: an order that
 * leaves the list between two pages (shipped, put on hold, deleted) can never make the next page skip a row.
 */
export const FOR_SHIPPING_PAGE_SIZE = 200;
export const FOR_SHIPPING_MAX_PAGE_SIZE = 1000;

export interface ForShippingCursor {
  at: string;
  id: string;
}

export function encodeForShippingCursor(row: { eligible_ship_at: string; id: string }): string {
  return `${row.eligible_ship_at}|${row.id}`;
}

// `at` is an ISO instant in practice, `id` a UUID; only their shape is checked here (both are bound as
// parameters, never put into SQL text) so a garbled cursor is refused instead of silently restarting the list.
// Exported so the Shipped and Removed/Cancelled cursors (worker/lib/listPaging.ts) check the same shapes.
export const AT_RE = /^[0-9TZ:.+\-]{8,40}$/;
export const ID_RE = /^[0-9A-Za-z-]{8,64}$/;

export function decodeForShippingCursor(raw: string): ForShippingCursor | null {
  const split = raw.lastIndexOf("|");
  if (split <= 0) return null;
  const at = raw.slice(0, split);
  const id = raw.slice(split + 1);
  if (!AT_RE.test(at) || !ID_RE.test(id)) return null;
  return { at, id };
}

export type ForShippingPaging = { limit: number; cursor: ForShippingCursor | null } | { error: string };

/** Reads `?limit=` (default 200, at most 1000) and `?cursor=` from a request's query values. */
export function parseForShippingPaging(query: { limit?: string; cursor?: string }): ForShippingPaging {
  let limit = FOR_SHIPPING_PAGE_SIZE;
  if (query.limit !== undefined && query.limit !== "") {
    const n = Number(query.limit);
    if (!Number.isInteger(n) || n < 1) return { error: "limit must be a positive whole number." };
    limit = Math.min(n, FOR_SHIPPING_MAX_PAGE_SIZE);
  }
  let cursor: ForShippingCursor | null = null;
  if (query.cursor !== undefined && query.cursor !== "") {
    cursor = decodeForShippingCursor(query.cursor);
    if (!cursor) return { error: "cursor is not valid." };
  }
  return { limit, cursor };
}
