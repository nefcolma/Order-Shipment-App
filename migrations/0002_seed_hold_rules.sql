-- Seed the confirmed hold-period rules (spec §3). effective_from = date this
-- migration is applied. allowed_variance_days=1 documents the "±1 business
-- day" language from the source doc, but per spec it is ALWAYS an admin-only
-- manual override (see orders.hold_override_*) — never applied automatically.
INSERT INTO hold_rules (id, state, nominal_business_days, allowed_variance_days, effective_from, active)
VALUES
  (lower(hex(randomblob(16))), 'AZ', 0, 1, date('now'), 1),
  (lower(hex(randomblob(16))), 'OR', 0, 1, date('now'), 1),
  (lower(hex(randomblob(16))), 'TX', 0, 1, date('now'), 1),
  (lower(hex(randomblob(16))), 'WA', 13, 1, date('now'), 1),
  (lower(hex(randomblob(16))), 'CA', 23, 1, date('now'), 1),
  (lower(hex(randomblob(16))), 'FL', 23, 1, date('now'), 1),
  (lower(hex(randomblob(16))), 'NV', 23, 1, date('now'), 1);
