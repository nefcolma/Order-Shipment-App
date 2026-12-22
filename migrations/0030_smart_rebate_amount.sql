-- Smart rebate amount (2026-12-22): urns × urn price × 16%, paid only for quarters that reach the threshold.
-- The price is what was really billed for the urn on the day it shipped, never today's Smart Charges amount.
-- urn_prices holds that price per ship day; the Odoo invoice sync and issuing a Billing invoice keep it up to date.
CREATE TABLE urn_prices (
  ship_day TEXT PRIMARY KEY,
  price REAL NOT NULL,
  updated_at TEXT NOT NULL
);

-- Read from every 2026 "Smart Orders" invoice line in Odoo: 45.15 for all urns shipped through 11/30, 46.15 since 12/01.
INSERT INTO urn_prices (ship_day, price, updated_at) VALUES
('2026-01-01', 45.15, '2026-12-22T00:00:00.000Z'),
('2026-12-01', 46.15, '2026-12-22T00:00:00.000Z');

-- The spreadsheet counts have no day, only a month; the price changed exactly on a month boundary.
ALTER TABLE smart_monthly_baseline ADD COLUMN urn_price REAL NOT NULL DEFAULT 45.15;
UPDATE smart_monthly_baseline SET urn_price = 46.15 WHERE month = '2026-12';
