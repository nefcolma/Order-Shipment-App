-- "Smart Access": a read-only, shared-password entry point into the same
-- Home + Shipments Dashboard data staff see, for a small, known group of
-- external parties (business partners, other funeral homes) — not the
-- individual-account customer portal (customers/customer_sessions), which
-- stays a separate, per-family realm scoped to only their own orders.
-- There is no per-person identity here (one shared password, not
-- individual accounts), so this session table carries no user/customer
-- reference — just a token proving the password was entered correctly.
CREATE TABLE smart_access_sessions (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT
);
CREATE INDEX idx_smart_access_sessions_expires ON smart_access_sessions(expires_at);

CREATE TABLE smart_access_login_attempts (
  id TEXT PRIMARY KEY,
  success INTEGER NOT NULL,
  ip_address TEXT,
  attempted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_smart_access_login_attempts_time ON smart_access_login_attempts(attempted_at);
