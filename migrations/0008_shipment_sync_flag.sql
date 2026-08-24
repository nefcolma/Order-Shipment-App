-- Persistent, dismissible badge for the manual "Sync now" action on the
-- Shipments Dashboard: 'NEW' when Sync just auto-linked an order into
-- Shipped for the first time, 'UPDATED' when an already-tracked shipment's
-- tracking number/status just changed as a result of that same sync.
-- Cleared (set back to NULL) when a staff member dismisses it — persists
-- across page loads/staff shifts until then, unlike a one-off toast.
ALTER TABLE shipments ADD COLUMN sync_flag TEXT;
