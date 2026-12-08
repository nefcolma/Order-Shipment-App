-- Labels a staff member took off an order, so the automatic linking never puts them back (2026-11-25).
--
-- Real case: order 8301000157722 was sent back to For Shipping twice ("Clear & Revert" on the Shipped tab, then put
-- on hold because the customer asked to wait) and both times the scheduled EasyPost label search found the same
-- label — it still exists in EasyPost, addressed to that customer — and linked it again within minutes, moving the
-- order back to Shipped. A row here means "never auto-link this tracker / tracking number to this order"; typing the
-- same tracking number by hand on the Shipped tab removes the row (a person decided it's right after all).
--
-- No foreign key to orders, on purpose: deleting an order for good must not fail on it.
CREATE TABLE shipment_link_exclusions (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  provider_tracker_id TEXT,
  tracking_number TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_shipment_link_exclusions_order ON shipment_link_exclusions(order_id);

-- One order can't hold the same EasyPost tracker twice. The label search and the webhook can both link the same label
-- at the same moment; on 2026-11-17 that created two identical shipments for 8301000157722, and clearing one of them
-- left the other behind. Checked before adding: production had no duplicates.
CREATE UNIQUE INDEX idx_shipments_order_tracker ON shipments(order_id, provider_tracker_id) WHERE provider_tracker_id IS NOT NULL;
