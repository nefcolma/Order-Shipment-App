-- Cut D1 rows_read on the Shipments Dashboard (2026-09-02).
--
-- The account blew through D1's free-tier daily limit of 5,000,000
-- rows_read, which made every read-incurring query start failing — that's
-- what produced the "Something went wrong." login errors (the login's
-- writes all succeeded; only the `UPDATE users SET last_login_at` step,
-- which has to read the row, failed).
--
-- Measured cause, per page load, against real production data
-- (10,342 orders / ~9,650 shipments):
--   * Shipped tab             29,155 rows read  <- ORDER BY an unindexed column
--   * Removed/Cancelled       10,343 rows read  <- full scan for soft-cancelled
--   * For Shipping             1,248 rows read  (already indexed, fine)
-- and the page fetched all three on every visit, filter change and search
-- keystroke — roughly 40,000 rows read per interaction.

-- Shipped orders by most recently processed. Without this, the ORDER BY
-- has to scan and sort every shipment row before applying LIMIT 500.
CREATE INDEX IF NOT EXISTS idx_shipments_label_created_at ON shipments(label_created_at);

-- `deleted_at IS NULL` is a filter on nearly every order query in the app
-- (all three dashboard tabs, the dashboard aggregates, the auto-link
-- candidate lookups), and `deleted_at IS NOT NULL` + ORDER BY deleted_at
-- drives the soft-deleted/soft-cancelled lists.
CREATE INDEX IF NOT EXISTS idx_orders_deleted_at ON orders(deleted_at);
