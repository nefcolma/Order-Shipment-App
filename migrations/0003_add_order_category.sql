-- Legacy vs Smart categorization, set explicitly at CET upload time (not
-- derived from row data — both real CET file formats have identical
-- columns). Nullable: the 41 orders already in production predate this
-- column and have no recorded category; they'll need manual
-- reclassification if they're ever included in a Legacy/Smart report.
ALTER TABLE import_batches ADD COLUMN category TEXT CHECK (category IN ('SMART', 'LEGACY'));
ALTER TABLE orders ADD COLUMN category TEXT CHECK (category IN ('SMART', 'LEGACY'));

CREATE INDEX idx_orders_category ON orders(category);
