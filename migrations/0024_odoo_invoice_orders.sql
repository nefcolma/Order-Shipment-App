-- Which orders each Odoo invoice bills (2026-10-21).
--
-- The `invoices` table is one row per Odoo invoice with at most ONE order_id,
-- which fits the old single-order invoices but not the weekly per-location
-- invoices Odoo has used since 2026 (one invoice, dozens of orders — each order
-- appears in its line names as "{Order Number} - {MM/DD/YYYY}"). This table
-- holds one row per (Odoo invoice, order) so the Shipped tab can show the
-- Invoice Number and set Invoice = Yes for every order an invoice bills.
--
-- order_id deliberately has no foreign key: hard-deleting an order (admin
-- "Delete Permanently") must not fail because of an invoice link, and a link
-- to a deleted order is harmless (everything reads this table by joining on
-- the order's id).
CREATE TABLE odoo_invoice_orders (
  odoo_invoice_id INTEGER NOT NULL,
  order_id TEXT NOT NULL,
  invoice_number TEXT NOT NULL,
  invoice_date TEXT,
  contract_number TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (odoo_invoice_id, order_id)
);
CREATE INDEX idx_odoo_invoice_orders_order ON odoo_invoice_orders(order_id);
