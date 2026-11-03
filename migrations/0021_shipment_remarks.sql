-- Per-package note on a shipment (2026-10-15).
--
-- An order can now have MORE than one shipment (a re-send of the same Order
-- Number: the Masterlist logs each package as its own row). The order-level
-- Remarks ("1 URN", "2 BOOKS") describe the whole order, so they can't say
-- that ONE package was books while another was the urn. This nullable column
-- carries that per-package note; the Dashboard's urn counts read it first and
-- fall back to the order's Remarks when it's empty, so every existing shipment
-- behaves exactly as before.
ALTER TABLE shipments ADD COLUMN remarks TEXT;
