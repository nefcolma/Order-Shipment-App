-- Corrects a mistake in 0014 (2026-09-02).
--
-- 0014 added a plain `orders(deleted_at)` index intending to speed up the
-- app's ubiquitous `deleted_at IS NULL` filter. It did the opposite:
-- essentially every row has `deleted_at IS NULL`, so that index matches
-- ~100% of the table and SQLite started preferring it over the genuinely
-- selective indexes (`idx_orders_status`, `idx_orders_eligible_ship_at`).
-- Measured against real production data, it made things worse, not better:
--   For Shipping   1,248 -> 10,963 rows read
--   Shipped tab   29,155 -> 39,500 rows read
--
-- A PARTIAL index on just the soft-deleted rows is the right shape: it's
-- tiny (only the handful of deleted/cancelled orders), it can't be chosen
-- for an `IS NULL` lookup at all, and it still fully serves the
-- soft-deleted / soft-cancelled lists that order by `deleted_at`.
--
-- Final measured result, same three queries:
--   For Shipping    1,248 rows read (unchanged — already optimal)
--   Shipped tab     1,000 rows read (was 29,155)
--   Soft-cancelled      1 row  read (was 10,343)
DROP INDEX IF EXISTS idx_orders_deleted_at;

CREATE INDEX IF NOT EXISTS idx_orders_soft_deleted ON orders(deleted_at) WHERE deleted_at IS NOT NULL;

-- Refresh the query planner's table statistics so it actually picks the
-- indexes above rather than guessing from stale/absent stats.
ANALYZE;
