-- Editable "Smart Charges" reference table (Shipments Dashboard tab).
-- Seeded with the real default items/amounts the user provided. Not read by
-- the report generator yet (bulkShippingReport.ts's own hardcoded product
-- constants already export correctly) — this is the source of truth for a
-- future wiring pass, per explicit user instruction to leave that for later.
CREATE TABLE smart_charges (
  id TEXT PRIMARY KEY,
  sort_order INTEGER NOT NULL,
  label TEXT NOT NULL,
  amount REAL,
  is_header INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by TEXT REFERENCES users(id)
);
CREATE INDEX idx_smart_charges_sort_order ON smart_charges(sort_order);

INSERT INTO smart_charges (id, sort_order, label, amount, is_header) VALUES
  ('sc_0001', 1, 'SKU-77635', 35.13, 0),
  ('sc_0002', 2, 'Shipping', 18.99, 0),
  ('sc_0003', 3, 'PO Box address fee', 15.00, 0),
  ('sc_0004', 4, 'Handling fee', 3.87, 0),
  ('sc_0005', 5, 'Guidebook', 2.76, 0),
  ('sc_0006', 6, 'Wood Urns', 30.87, 0),
  ('sc_0007', 7, 'Replacement Card', 5.99, 0),
  ('sc_0008', 8, 'Shipping for Guidebook', 5.00, 0),
  ('sc_0009', 9, 'Stamp', 1.10, 0),
  ('sc_0010', 10, 'Combined shipments discount fee', 3.00, 0),
  ('sc_0011', 11, 'Return Charge 1', NULL, 1),
  ('sc_0012', 12, 'Handling charges', 3.60, 0),
  ('sc_0013', 13, 'Envelope, label and postage', 1.00, 0),
  ('sc_0014', 14, 'Total', 4.60, 0),
  ('sc_0015', 15, 'Return Charge 2', NULL, 1),
  ('sc_0016', 16, 'Shipping each units for all locations', 18.99, 0),
  ('sc_0017', 17, 'Handling charges', 3.60, 0),
  ('sc_0018', 18, 'Total', 22.59, 0),
  ('sc_0019', 19, 'Overnight Shipping', 72.15, 0);
