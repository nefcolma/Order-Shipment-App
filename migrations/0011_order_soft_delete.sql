-- Reversible "soft delete" for orders — a new, safer alternative to the
-- existing hard DELETE /api/v1/orders/:orderId (still there, still
-- ADMIN-only, still permanent). Any authenticated staff can soft-delete
-- (it's undoable, unlike the hard delete), which also removes the need
-- for the hard delete's own shipment-block guard for everyday use.
ALTER TABLE orders ADD COLUMN deleted_at TEXT;
ALTER TABLE orders ADD COLUMN deleted_by TEXT REFERENCES users(id);
ALTER TABLE orders ADD COLUMN deleted_reason TEXT;
