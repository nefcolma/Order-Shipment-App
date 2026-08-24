-- Manual Yes/No flag for whether an invoice was sent for this order,
-- replacing the honest "—" placeholder in Shipped's Invoice column
-- (still no real billing/invoice system — Milestone 7 isn't built — this
-- is just a staff-set marker, not a computed value). NULL means nobody
-- has set it yet, distinct from an explicit "No".
ALTER TABLE orders ADD COLUMN invoice_sent TEXT;
