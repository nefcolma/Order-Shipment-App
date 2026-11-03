-- Billing section (2026-10-20): weekly invoices per Smart location, created and
-- numbered in the dashboard. Nothing here writes to Odoo (a later phase will
-- create DRAFT backups there; they must never be posted as a second original).
--
-- A weekly invoice covers every shipment labeled Friday..Thursday (Central) for
-- one location (the first 4 digits of the Order Number; "GENERAL" for orders
-- without one, e.g. urn-only "Smart Order" sales). Lines are editable while the
-- invoice is a DRAFT; ISSUING assigns the number and locks it; VOID frees its
-- shipments so they can be billed again.
--
-- The lines live inside the invoice row as JSON (lines_json): they are only
-- ever read/written together with the invoice, never queried on their own, and
-- one statement per invoice stays atomic and far below D1's bound-parameter
-- ceiling (a 60-order invoice has ~200 lines).

CREATE TABLE billing_invoices (
  id TEXT PRIMARY KEY,
  location_code TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  week_start TEXT NOT NULL,          -- the Friday, YYYY-MM-DD
  week_end TEXT NOT NULL,            -- the Thursday, YYYY-MM-DD
  invoice_date TEXT NOT NULL,        -- YYYY-MM-DD (printed on the invoice)
  due_date TEXT NOT NULL,            -- invoice_date + payment terms
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','ISSUED','VOID')),
  invoice_number TEXT,               -- assigned when ISSUED, e.g. SC/2026/00001
  order_count INTEGER NOT NULL DEFAULT 0,
  total REAL NOT NULL DEFAULT 0,
  lines_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  issued_by TEXT REFERENCES users(id),
  issued_at TEXT,
  voided_by TEXT REFERENCES users(id),
  voided_at TEXT,
  void_reason TEXT
);
CREATE UNIQUE INDEX idx_billing_invoices_number ON billing_invoices(invoice_number) WHERE invoice_number IS NOT NULL;
CREATE INDEX idx_billing_invoices_week ON billing_invoices(week_end, location_code);

-- One row per shipment that an active (DRAFT or ISSUED) invoice covers. The
-- UNIQUE index is what guarantees a shipment is never billed twice; rows are
-- deleted when a draft is discarded or an invoice is voided.
CREATE TABLE billing_invoice_shipments (
  invoice_id TEXT NOT NULL REFERENCES billing_invoices(id),
  shipment_id TEXT NOT NULL REFERENCES shipments(id),
  order_id TEXT NOT NULL REFERENCES orders(id)
);
CREATE UNIQUE INDEX idx_billing_shipments_shipment ON billing_invoice_shipments(shipment_id);
CREATE INDEX idx_billing_shipments_invoice ON billing_invoice_shipments(invoice_id);
CREATE INDEX idx_billing_shipments_order ON billing_invoice_shipments(order_id);

-- Invoice-number sequence per year (see worker/lib/billing.ts). The app uses
-- its own series ("SC/2026/00001"): Odoo's INV/2026/NNNNN sequence is shared
-- with the web store (INV/2026/01976-01984 were already web invoices on
-- 2026-10-20), so continuing it here would collide every day. `next_number`
-- is editable by an ADMIN.
CREATE TABLE billing_counters (
  year INTEGER PRIMARY KEY,
  next_number INTEGER NOT NULL
);

-- Fee catalog rows the invoice reads by code (same pattern as the three product
-- lines added in 0007: code = stable lookup key, label/amount stay editable,
-- coded rows can't be deleted). Amounts confirmed by the owner 2026-10-20 and
-- matching what the real Odoo invoices charge today.
UPDATE smart_charges SET code = 'COMBINED_DISCOUNT'
  WHERE code IS NULL AND label = 'Combined shipments discount fee';
INSERT INTO smart_charges (id, sort_order, label, amount, is_header, sku, code)
SELECT 'sc_combined_discount', 10, 'Combined shipments discount fee', 3.00, 0, NULL, 'COMBINED_DISCOUNT'
WHERE NOT EXISTS (SELECT 1 FROM smart_charges WHERE code = 'COMBINED_DISCOUNT');
INSERT INTO smart_charges (id, sort_order, label, amount, is_header, sku, code) VALUES
  ('sc_shipping_fee', 30, 'Shipping Fee', 19.49, 0, NULL, 'SHIPPING_FEE'),
  ('sc_po_box_fee', 31, 'PO Box Address Fee', 15.00, 0, NULL, 'PO_BOX_FEE'),
  ('sc_handling_fee', 32, 'Handling Fee - Smarts', 1.50, 0, NULL, 'HANDLING_FEE'),
  ('sc_book_shipping_fee', 33, 'Shipping Fee - Book Only', 5.00, 0, NULL, 'BOOK_SHIPPING_FEE'),
  ('sc_address_correction_fee', 34, 'Address Correction Fee', 25.00, 0, NULL, 'ADDRESS_CORRECTION_FEE'),
  ('sc_return_handling_fee', 35, 'Handling Fee - Smarts (return label)', 3.60, 0, NULL, 'RETURN_HANDLING_FEE');
