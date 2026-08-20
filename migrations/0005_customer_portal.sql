-- Customer-facing tracking portal: a fully separate identity realm from
-- staff (own tables, own session cookie, own middleware) so a customer
-- session can never satisfy staff requireAuth or vice versa. Mirrors the
-- shape of users/sessions/login_attempts (migration 0001).

CREATE TABLE customers (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE customer_sessions (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT
);
CREATE INDEX idx_customer_sessions_customer ON customer_sessions(customer_id);
CREATE INDEX idx_customer_sessions_expires ON customer_sessions(expires_at);

CREATE TABLE customer_login_attempts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  success INTEGER NOT NULL,
  ip_address TEXT,
  attempted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_customer_login_attempts_email_time ON customer_login_attempts(email, attempted_at);

-- Links a customer account to an order. verification_method is always
-- 'NONE' for now (per explicit user decision: Contract Number alone is
-- proof enough for this pass, no contact-match/OTP) — the column exists
-- so a future migration can record a stronger method going forward without
-- a schema change, and to tell already-linked (unverified) rows apart from
-- whatever comes later.
CREATE TABLE customer_order_links (
  customer_id TEXT NOT NULL REFERENCES customers(id),
  order_id TEXT NOT NULL REFERENCES orders(id),
  verification_method TEXT NOT NULL DEFAULT 'NONE',
  linked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (customer_id, order_id)
);
CREATE INDEX idx_customer_order_links_order ON customer_order_links(order_id);

-- Rate-limits the public anonymous /track lookup the same way
-- login_attempts already rate-limits staff login — Contract Numbers are a
-- large keyspace but this closes off casual enumeration.
CREATE TABLE track_lookup_attempts (
  id TEXT PRIMARY KEY,
  contract_number TEXT NOT NULL,
  success INTEGER NOT NULL,
  ip_address TEXT,
  attempted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_track_lookup_attempts_ip_time ON track_lookup_attempts(ip_address, attempted_at);
