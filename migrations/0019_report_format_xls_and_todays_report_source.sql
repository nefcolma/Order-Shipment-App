-- Two independent schema changes, both needed for the same request
-- (2026-09-15): reports now generate as real .xls (BIFF8) files instead of
-- .xlsx, because Odoo cannot read the newer OOXML format; and the
-- "todays-report" on-demand generation path (added 2026-09-10, previously
-- a pure read with no DB/R2 writes at all) now persists real
-- shipping_batches/report_files rows so Report History actually reflects
-- what staff download day to day, not just the increasingly-rare real
-- READY_TO_SHIP batch-reservation flow.

-- report_files.format was CHECK-constrained to ('XLSX', 'CSV'). SQLite
-- can't ALTER a CHECK constraint directly, so this rebuilds the table
-- (same pattern already used in migration 0004 for template_key) and
-- drops the CHECK entirely in favor of application-level validation,
-- since this project has already changed the real output format once
-- (Milestone 4.5) and just changed it again here.
PRAGMA foreign_keys = OFF;

CREATE TABLE report_files_new (
  id TEXT PRIMARY KEY,
  shipping_batch_id TEXT NOT NULL REFERENCES shipping_batches(id),
  template_key TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  format TEXT NOT NULL,
  storage_location TEXT NOT NULL,
  checksum TEXT NOT NULL,
  row_count INTEGER NOT NULL DEFAULT 0,
  generated_by TEXT NOT NULL REFERENCES users(id),
  generated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO report_files_new SELECT * FROM report_files;

DROP TABLE report_files;
ALTER TABLE report_files_new RENAME TO report_files;

CREATE INDEX idx_report_files_batch ON report_files(shipping_batch_id);

PRAGMA foreign_keys = ON;

-- Distinguishes a real batch created by reserving READY_TO_SHIP orders
-- (the original, order-count-affecting pipeline) from one created purely
-- to log an on-demand "today's already-shipped orders" report download —
-- the latter never touches orders.order_status/active_shipping_batch_id
-- at all, so it must never be confused with a real reservation when
-- deciding, e.g., whether a batch needs to be voided before an order can
-- change status. Existing rows are all real reservations.
ALTER TABLE shipping_batches ADD COLUMN source TEXT NOT NULL DEFAULT 'RESERVED' CHECK (source IN ('RESERVED', 'TODAYS_SHIPPED'));
