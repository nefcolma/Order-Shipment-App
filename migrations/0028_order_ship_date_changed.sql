-- Marks an order whose Expected Ship Date was changed by hand (2026-11-25, explicit request: a legend telling staff
-- the ship date changed — real case 8301000157722, put on hold until 12/28 because the customer asked to wait).
--
-- Set by every manual change of orders.eligible_ship_at: the ±1-day hold override, Hold with a release date,
-- "Release now", the Expected Ship Date editor and a state change that recalculates the hold. Never by the CET
-- import, the midnight release job or a hold rule being resolved (those compute the date, nobody changed it).
-- ship_date_previous keeps the ORIGINAL date, from before the first manual change (the full history is in audit_log).
-- Not backfilled.
ALTER TABLE orders ADD COLUMN ship_date_changed_at TEXT;
ALTER TABLE orders ADD COLUMN ship_date_previous TEXT;
