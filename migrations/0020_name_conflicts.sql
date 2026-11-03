-- Name conflicts on duplicate Order Numbers (2026-10-14).
--
-- Until now a CET row whose Order Number was already registered was always
-- skipped, and the incoming row's data was thrown away — even when the
-- incoming NAME differed from the one on file (a real case: 810230003835 was
-- stored as "Henley, Jill A" while a later Legacy file carried "Hensley,
-- Jill A", the correct spelling, and there was no way to pick it).
--
-- A duplicate with a DIFFERENT name is now kept as an open
-- DUPLICATE_NAME_CONFLICT issue that carries the incoming names/address in
-- import_issues.incoming_value (JSON) and points at the existing order via
-- existing_order_id, so staff can choose which record to keep from the
-- Shipments page. A duplicate with the SAME name is still skipped as before.
--
-- import_issues.issue_code is CHECK-constrained and SQLite can't ALTER a
-- CHECK, so the table is rebuilt (same pattern as migrations 0004 / 0019)
-- with the new code added to the list. Nothing references import_issues by
-- foreign key (verified), so it is safe to drop and recreate.
PRAGMA foreign_keys = OFF;

CREATE TABLE import_issues_new (
  id TEXT PRIMARY KEY,
  import_batch_id TEXT NOT NULL REFERENCES import_batches(id),
  row_number INTEGER NOT NULL,
  contract_number TEXT,
  field_name TEXT,
  issue_code TEXT NOT NULL CHECK (issue_code IN (
    'MISSING_REQUIRED_FIELD','INVALID_DATE','INVALID_STATE','NO_HOLD_RULE','INVALID_ZIP',
    'DUPLICATE_IN_FILE','DUPLICATE_EXISTING_ORDER','CONFLICTING_DUPLICATE',
    'FILE_SCHEMA_MISMATCH','UNSAFE_FILE','LATE_ORDER_RECEIVED','DUPLICATE_NAME_CONFLICT'
  )),
  severity TEXT NOT NULL CHECK (severity IN ('LOW','MEDIUM','HIGH')),
  message TEXT NOT NULL,
  incoming_value TEXT,
  existing_order_id TEXT REFERENCES orders(id),
  resolved_at TEXT,
  resolved_by TEXT REFERENCES users(id),
  resolution_notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

INSERT INTO import_issues_new (
  id, import_batch_id, row_number, contract_number, field_name, issue_code, severity,
  message, incoming_value, existing_order_id, resolved_at, resolved_by, resolution_notes, created_at
)
SELECT
  id, import_batch_id, row_number, contract_number, field_name, issue_code, severity,
  message, incoming_value, existing_order_id, resolved_at, resolved_by, resolution_notes, created_at
FROM import_issues;

DROP TABLE import_issues;
ALTER TABLE import_issues_new RENAME TO import_issues;

CREATE INDEX idx_import_issues_batch ON import_issues(import_batch_id);
CREATE INDEX idx_import_issues_contract ON import_issues(contract_number);
CREATE INDEX idx_import_issues_code ON import_issues(issue_code);

-- Shipments loads every currently-open name conflict in one query; this
-- partial index keeps that lookup tiny regardless of how many (resolved)
-- conflicts accumulate.
CREATE INDEX idx_import_issues_open_name_conflict
  ON import_issues(existing_order_id)
  WHERE issue_code = 'DUPLICATE_NAME_CONFLICT' AND resolved_at IS NULL;

PRAGMA foreign_keys = ON;
