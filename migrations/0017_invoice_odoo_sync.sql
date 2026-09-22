-- Wires up the `invoices` table (scaffolded but never used since
-- migration 0001) for the new read-only Odoo invoice sync (2026-09-03).
--
-- SQLite has no ALTER COLUMN, so relaxing contract_number's NOT NULL means
-- rebuilding the table. The table is currently empty (never populated),
-- so this is a plain recreate, not a real data migration.
--
-- contract_number becomes nullable: a "Combined" invoice (multiple orders
-- billed together) genuinely has no single Contract Number until a staff
-- member resolves it manually — see worker/lib/invoiceMatching.ts.
CREATE TABLE invoices_new (
  id TEXT PRIMARY KEY,
  invoice_number TEXT NOT NULL,
  contract_number TEXT,
  order_id TEXT REFERENCES orders(id),
  invoice_date TEXT,
  amount REAL,
  currency TEXT NOT NULL DEFAULT 'USD',
  source_import_batch_id TEXT REFERENCES import_batches(id),
  reconciliation_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (reconciliation_status IN (
    'PENDING','MATCHED','DISCREPANCY','RESOLVED'
  )),
  -- Odoo's own immutable account.move id — the idempotent re-sync key.
  -- Unlike invoice_number (human-editable in Odoo), this never changes.
  odoo_record_id INTEGER,
  -- How the contract_number/order_id link was established. CONFIRMED
  -- covers both a clean single-line-item match and any manual staff edit;
  -- SUGGESTED is a best-effort amount+name guess on a Combined invoice
  -- that still needs a human to confirm; UNMATCHED means neither approach
  -- found anything and it's queued for manual review.
  match_confidence TEXT CHECK (match_confidence IN ('CONFIRMED','SUGGESTED','UNMATCHED')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

INSERT INTO invoices_new (id, invoice_number, contract_number, order_id, invoice_date, amount, currency, source_import_batch_id, reconciliation_status, created_at)
SELECT id, invoice_number, contract_number, order_id, invoice_date, amount, currency, source_import_batch_id, reconciliation_status, created_at FROM invoices;

DROP TABLE invoices;
ALTER TABLE invoices_new RENAME TO invoices;

CREATE INDEX idx_invoices_contract ON invoices(contract_number);
CREATE INDEX idx_invoices_order ON invoices(order_id);
CREATE INDEX idx_invoices_number ON invoices(invoice_number);
CREATE UNIQUE INDEX idx_invoices_odoo_record_id ON invoices(odoo_record_id) WHERE odoo_record_id IS NOT NULL;
