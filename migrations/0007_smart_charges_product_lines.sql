-- Wires the real bulk-shipping report's 2-3 product lines (previously
-- hardcoded constants in worker/lib/bulkShippingReport.ts) into the
-- editable smart_charges table, per explicit user instruction. These are
-- unrelated to the 19 pre-existing fee-schedule rows (different SKUs,
-- different prices) — added as new rows rather than reinterpreting the
-- existing ones.
--
-- `code` is a stable internal identifier the report generator looks up by
-- (SMART_LINE_1/SMART_LINE_2/LEGACY_LINE_3) so renaming the human-facing
-- `label` never breaks the lookup. `sku` is the fixed catalog SKU printed
-- on the report. Both are NULL for ordinary fee-schedule rows.
ALTER TABLE smart_charges ADD COLUMN sku TEXT;
ALTER TABLE smart_charges ADD COLUMN code TEXT;
CREATE UNIQUE INDEX idx_smart_charges_code ON smart_charges(code) WHERE code IS NOT NULL;

INSERT INTO smart_charges (id, sort_order, label, amount, is_header, sku, code) VALUES
  ('sc_smart_line_1', 20, 'PREPAID(SMARTS)', 6.26, 0, '10001', 'SMART_LINE_1'),
  ('sc_smart_line_2', 21, 'Scheme of Smart USA URN', 45.15, 0, '18570', 'SMART_LINE_2'),
  ('sc_legacy_line_3', 22, 'Smarts Legacy Link QR CODE', 3.00, 0, '75469', 'LEGACY_LINE_3');
