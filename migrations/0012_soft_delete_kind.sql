-- Distinguishes the two soft-delete variants added in migration 0011:
-- 'DELETED' (via the Delete button, hidden everywhere, restorable from the
-- Deleted Orders page) vs 'CANCELLED' (via the new Cancel button — same
-- reversible mechanism, but surfaced in Shipments' existing Removed/
-- Cancelled tab instead, alongside real order_status='CANCELED' orders and
-- RETURN_TO_SENDER shipments). NULL until a row is soft-deleted.
ALTER TABLE orders ADD COLUMN soft_delete_kind TEXT CHECK (soft_delete_kind IN ('DELETED', 'CANCELLED'));
