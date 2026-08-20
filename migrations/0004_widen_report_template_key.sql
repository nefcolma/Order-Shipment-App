-- report_files.template_key was CHECK-constrained to the old placeholder
-- REPORT_1..4 values (Milestone 4, before the real report format was known).
-- The real format is 4 categories (SMART_INDIVIDUAL, SMART_COMBINED,
-- LEGACY_INDIVIDUAL, LEGACY_COMBINED) per CLAUDE.md. SQLite can't ALTER a
-- CHECK constraint directly, so this rebuilds the table (standard SQLite
-- migration pattern) and drops the CHECK entirely in favor of application-
-- level validation, since this categorization has already changed once and
-- may again.
PRAGMA foreign_keys = OFF;

CREATE TABLE report_files_new (
  id TEXT PRIMARY KEY,
  shipping_batch_id TEXT NOT NULL REFERENCES shipping_batches(id),
  template_key TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  format TEXT NOT NULL CHECK (format IN ('XLSX', 'CSV')),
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
