-- When an order's delivery address was last changed inside the app (2026-10-30).
--
-- Set by the edit-address dialog (PATCH /orders/:id/address) and when a name/address review applies an uploaded
-- address over the one on file. NULL means "never edited here", which is every existing order — nothing is
-- backfilled on purpose: earlier corrections were made by hand on the data, not through the app.
--
-- The Shipments tables highlight a row whose value is set (the same burgundy as a partially shipped order), so staff
-- notice that the address they are about to ship to is not the one the order was loaded with. The Audit Log keeps the
-- before/after values and the reason; this column only records that it was edited, and when.
ALTER TABLE orders ADD COLUMN address_edited_at TEXT;
