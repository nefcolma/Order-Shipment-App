-- Cached Dashboard (Home) summary, to stop it dominating D1 rows_read
-- (2026-09-02).
--
-- Measured per Dashboard load against real production data (10,484 orders /
-- ~9,840 shipments), the five queries behind that page cost:
--     GROUP BY order_status              10,484 rows read
--     COUNT shipments shipped YTD         9,841
--     GROUP BY state, order_status       20,968
--     latest import batch                     1
--     shipments missing tracking number     197
--                                      ~= 41,500 rows read, every load
--
-- At the free tier's 5,000,000/day that's only ~120 Dashboard views before
-- reads start failing app-wide — and Home is the page every login lands on.
--
-- The payload is stored as a single JSON row, recomputed lazily: a request
-- reads this one row (1 rows_read) and only recomputes when the stored copy
-- is older than the TTL. Deliberately NOT recomputed on the 15-minute Cron:
-- a fixed schedule would cost 96 x 41,500 = ~4,000,000 rows_read per day on
-- its own, whether or not anyone ever opens the page — worse than no cache
-- at all. Lazy means the cost can never exceed real usage.
CREATE TABLE IF NOT EXISTS dashboard_cache (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  computed_at TEXT NOT NULL
);

-- Makes the recompute itself cheaper, so even the refreshes cost less.
-- `shipped_at` is non-null on only a small fraction of shipments (the
-- Masterlist Backfill never populated it), so a partial index turns that
-- COUNT from a ~9,841-row scan into a handful of index entries. Partial by
-- design — a plain index on a mostly-NULL column risks the same planner
-- regression that migration 0015 had to undo.
CREATE INDEX IF NOT EXISTS idx_shipments_shipped_at ON shipments(shipped_at) WHERE shipped_at IS NOT NULL;

-- Serves the "orders by state and status" breakdown as an ordered index
-- scan instead of a full scan plus sort (measured at 20,968 rows read —
-- roughly twice the table — because of that sort).
CREATE INDEX IF NOT EXISTS idx_orders_state_status ON orders(state, order_status);
