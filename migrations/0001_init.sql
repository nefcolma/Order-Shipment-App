-- Initial schema for Smart Cremation Order Management & Shipment App
-- D1 (SQLite dialect). Booleans stored as INTEGER 0/1. JSON stored as TEXT.
-- Timestamps stored as ISO-8601 UTC strings (TEXT) unless noted otherwise.

PRAGMA foreign_keys = ON;

-- =========================================================================
-- users / auth
-- =========================================================================
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('OPERATIONS','ADMIN')),
  active INTEGER NOT NULL DEFAULT 1,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);

CREATE TABLE login_attempts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  success INTEGER NOT NULL,
  ip_address TEXT,
  attempted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_login_attempts_email_time ON login_attempts(email, attempted_at);

-- =========================================================================
-- hold rules
-- =========================================================================
CREATE TABLE hold_rules (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  nominal_business_days INTEGER NOT NULL CHECK (nominal_business_days >= 0),
  allowed_variance_days INTEGER NOT NULL DEFAULT 1,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT REFERENCES users(id),
  updated_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_hold_rules_state_active ON hold_rules(state, active);

-- =========================================================================
-- import batches
-- =========================================================================
CREATE TABLE import_batches (
  id TEXT PRIMARY KEY,
  import_mode TEXT NOT NULL CHECK (import_mode IN ('OPERATIONAL','HISTORICAL_BACKFILL')),
  original_filename TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  storage_location TEXT NOT NULL,
  uploaded_by TEXT NOT NULL REFERENCES users(id),
  uploaded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  status TEXT NOT NULL CHECK (status IN ('UPLOADED','VALIDATING','REJECTED','IMPORTED','IMPORTED_WITH_WARNINGS','FAILED')),
  total_rows INTEGER NOT NULL DEFAULT 0,
  imported_rows INTEGER NOT NULL DEFAULT 0,
  duplicate_rows INTEGER NOT NULL DEFAULT 0,
  error_rows INTEGER NOT NULL DEFAULT 0,
  immediate_queue_rows INTEGER NOT NULL DEFAULT 0,
  held_rows INTEGER NOT NULL DEFAULT 0,
  prior_batch_id TEXT REFERENCES import_batches(id),
  completed_at TEXT
);
CREATE INDEX idx_import_batches_hash ON import_batches(file_hash);
CREATE INDEX idx_import_batches_uploaded_at ON import_batches(uploaded_at);

-- =========================================================================
-- orders (canonical)
-- =========================================================================
CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  contract_number TEXT NOT NULL UNIQUE,

  sale_date TEXT,
  sale_entry_date TEXT NOT NULL,

  purchaser_name TEXT,
  primary_street_address TEXT,
  secondary_address TEXT,
  city TEXT,
  state_raw TEXT,
  state TEXT NOT NULL,
  zip TEXT,

  primary_phone_raw TEXT,
  primary_phone_normalized TEXT,
  email_raw TEXT,
  email_normalized TEXT,

  beneficiary_name TEXT,
  beneficiary_last_name TEXT,
  beneficiary_first_name TEXT,
  beneficiary_middle_name TEXT,
  beneficiary_prefix TEXT,

  sales_type_cd TEXT,
  sales_status_cd TEXT,
  sales_need_type_cd TEXT,
  special_comments TEXT,

  shipping_recipient_name TEXT NOT NULL,
  shipping_recipient_source TEXT NOT NULL CHECK (shipping_recipient_source IN ('PURCHASER','BENEFICIARY','MANUAL')),

  hold_rule_id TEXT REFERENCES hold_rules(id),
  hold_days_applied INTEGER NOT NULL DEFAULT 0,
  hold_override_days INTEGER,
  hold_override_reason TEXT,
  hold_override_by TEXT REFERENCES users(id),
  hold_override_at TEXT,

  eligible_ship_at TEXT NOT NULL,
  queue_entered_at TEXT,

  order_status TEXT NOT NULL CHECK (order_status IN (
    'ON_HOLD','READY_TO_SHIP','BATCHED','LABEL_CREATED','IN_TRANSIT','DELIVERED',
    'HISTORICAL_UNRECONCILED','DELIVERY_EXCEPTION','ADDRESS_CHANGE_REQUIRED','RETURN_TO_SENDER','CANCELED'
  )),

  import_mode TEXT NOT NULL CHECK (import_mode IN ('OPERATIONAL','HISTORICAL_BACKFILL')),
  source_import_batch_id TEXT NOT NULL REFERENCES import_batches(id),
  source_row_number INTEGER NOT NULL,
  raw_source_row TEXT NOT NULL,

  active_shipping_batch_id TEXT,

  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_orders_state ON orders(state);
CREATE INDEX idx_orders_status ON orders(order_status);
CREATE INDEX idx_orders_eligible_ship_at ON orders(eligible_ship_at);
CREATE INDEX idx_orders_sale_entry_date ON orders(sale_entry_date);
CREATE INDEX idx_orders_import_mode ON orders(import_mode);
CREATE INDEX idx_orders_batch ON orders(source_import_batch_id);
CREATE INDEX idx_orders_purchaser_name ON orders(purchaser_name);
CREATE INDEX idx_orders_shipping_recipient_name ON orders(shipping_recipient_name);

-- =========================================================================
-- import issues (validation errors + duplicate findings)
-- =========================================================================
CREATE TABLE import_issues (
  id TEXT PRIMARY KEY,
  import_batch_id TEXT NOT NULL REFERENCES import_batches(id),
  row_number INTEGER NOT NULL,
  contract_number TEXT,
  field_name TEXT,
  issue_code TEXT NOT NULL CHECK (issue_code IN (
    'MISSING_REQUIRED_FIELD','INVALID_DATE','INVALID_STATE','NO_HOLD_RULE','INVALID_ZIP',
    'DUPLICATE_IN_FILE','DUPLICATE_EXISTING_ORDER','CONFLICTING_DUPLICATE',
    'FILE_SCHEMA_MISMATCH','UNSAFE_FILE','LATE_ORDER_RECEIVED'
  )),
  severity TEXT NOT NULL CHECK (severity IN ('LOW','MEDIUM','HIGH')),
  message TEXT NOT NULL,
  incoming_value TEXT,
  existing_order_id TEXT REFERENCES orders(id),
  resolved_at TEXT,
  resolved_by TEXT REFERENCES users(id),
  resolution_notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_import_issues_batch ON import_issues(import_batch_id);
CREATE INDEX idx_import_issues_contract ON import_issues(contract_number);
CREATE INDEX idx_import_issues_code ON import_issues(issue_code);

-- =========================================================================
-- shipping batches + report files
-- =========================================================================
CREATE TABLE shipping_batches (
  id TEXT PRIMARY KEY,
  batch_number TEXT NOT NULL UNIQUE,
  business_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('GENERATING','COMPLETE','FAILED','VOIDED')),
  generated_by TEXT NOT NULL REFERENCES users(id),
  generated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  report_version INTEGER NOT NULL DEFAULT 1,
  order_count INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT UNIQUE,
  voided_at TEXT,
  voided_by TEXT REFERENCES users(id),
  void_reason TEXT
);
CREATE INDEX idx_shipping_batches_business_date ON shipping_batches(business_date);

CREATE TABLE shipping_batch_orders (
  shipping_batch_id TEXT NOT NULL REFERENCES shipping_batches(id),
  order_id TEXT NOT NULL REFERENCES orders(id),
  added_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (shipping_batch_id, order_id)
);
CREATE INDEX idx_sbo_order ON shipping_batch_orders(order_id);

CREATE TABLE report_files (
  id TEXT PRIMARY KEY,
  shipping_batch_id TEXT NOT NULL REFERENCES shipping_batches(id),
  template_key TEXT NOT NULL CHECK (template_key IN ('REPORT_1','REPORT_2','REPORT_3','REPORT_4')),
  version INTEGER NOT NULL DEFAULT 1,
  format TEXT NOT NULL CHECK (format IN ('XLSX','CSV')),
  storage_location TEXT NOT NULL,
  checksum TEXT NOT NULL,
  row_count INTEGER NOT NULL DEFAULT 0,
  generated_by TEXT NOT NULL REFERENCES users(id),
  generated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_report_files_batch ON report_files(shipping_batch_id);

-- =========================================================================
-- shipments + events (EasyPost)
-- =========================================================================
CREATE TABLE shipments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  shipping_batch_id TEXT REFERENCES shipping_batches(id),
  provider TEXT NOT NULL DEFAULT 'EASYPOST',
  provider_shipment_id TEXT,
  provider_tracker_id TEXT,
  carrier TEXT,
  tracking_number TEXT,
  normalized_status TEXT NOT NULL DEFAULT 'NOT_CREATED' CHECK (normalized_status IN (
    'NOT_CREATED','LABEL_CREATED','PRE_TRANSIT','IN_TRANSIT','OUT_FOR_DELIVERY','DELIVERED',
    'DELIVERY_EXCEPTION','ADDRESS_CHANGE_REQUIRED','RETURN_TO_SENDER','CANCELED','UNKNOWN'
  )),
  provider_status TEXT,
  label_created_at TEXT,
  shipped_at TEXT,
  delivered_at TEXT,
  return_to_sender INTEGER NOT NULL DEFAULT 0,
  address_change_required INTEGER NOT NULL DEFAULT 0,
  address_change_acknowledged_at TEXT,
  address_change_acknowledged_by TEXT REFERENCES users(id),
  provider_detail TEXT,
  sync_stale INTEGER NOT NULL DEFAULT 0,
  last_synced_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_shipments_order ON shipments(order_id);
CREATE INDEX idx_shipments_status ON shipments(normalized_status);
CREATE INDEX idx_shipments_provider_shipment ON shipments(provider_shipment_id);
CREATE INDEX idx_shipments_tracking ON shipments(tracking_number);
CREATE INDEX idx_shipments_last_synced ON shipments(last_synced_at);

CREATE TABLE shipment_events (
  id TEXT PRIMARY KEY,
  shipment_id TEXT NOT NULL REFERENCES shipments(id),
  provider_event_id TEXT,
  event_type TEXT,
  provider_status TEXT,
  normalized_status TEXT,
  event_time TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  raw_payload TEXT
);
CREATE UNIQUE INDEX idx_shipment_events_provider_event ON shipment_events(provider_event_id) WHERE provider_event_id IS NOT NULL;
CREATE INDEX idx_shipment_events_shipment ON shipment_events(shipment_id, event_time);

-- =========================================================================
-- invoices + Odoo payment snapshots
-- =========================================================================
CREATE TABLE invoices (
  id TEXT PRIMARY KEY,
  invoice_number TEXT NOT NULL,
  contract_number TEXT NOT NULL,
  order_id TEXT REFERENCES orders(id),
  invoice_date TEXT,
  amount REAL,
  currency TEXT NOT NULL DEFAULT 'USD',
  source_import_batch_id TEXT REFERENCES import_batches(id),
  reconciliation_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (reconciliation_status IN (
    'PENDING','MATCHED','DISCREPANCY','RESOLVED'
  )),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_invoices_contract ON invoices(contract_number);
CREATE INDEX idx_invoices_order ON invoices(order_id);
CREATE INDEX idx_invoices_number ON invoices(invoice_number);

CREATE TABLE payment_status_snapshots (
  id TEXT PRIMARY KEY,
  order_id TEXT REFERENCES orders(id),
  invoice_id TEXT REFERENCES invoices(id),
  odoo_record_id TEXT,
  raw_odoo_status TEXT,
  normalized_payment_status TEXT CHECK (normalized_payment_status IN (
    'UNKNOWN','UNPAID','PARTIALLY_PAID','PAID','OVERDUE','CANCELED','REVERSED'
  )),
  amount_due REAL,
  amount_paid REAL,
  synced_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_pss_order ON payment_status_snapshots(order_id);
CREATE INDEX idx_pss_invoice ON payment_status_snapshots(invoice_id);

CREATE TABLE reconciliation_findings (
  id TEXT PRIMARY KEY,
  finding_type TEXT NOT NULL,
  order_id TEXT REFERENCES orders(id),
  invoice_id TEXT REFERENCES invoices(id),
  severity TEXT NOT NULL CHECK (severity IN ('LOW','MEDIUM','HIGH')),
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RESOLVED','DISMISSED')),
  resolved_at TEXT,
  resolved_by TEXT REFERENCES users(id),
  resolution_notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_reconciliation_findings_status ON reconciliation_findings(status);

-- =========================================================================
-- anomalies (3-layer overseer engine)
-- =========================================================================
CREATE TABLE anomalies (
  id TEXT PRIMARY KEY,
  finding_type TEXT NOT NULL,
  scope TEXT,
  severity TEXT NOT NULL CHECK (severity IN ('LOW','MEDIUM','HIGH')),
  confidence REAL,
  title TEXT NOT NULL,
  explanation TEXT,
  evidence TEXT NOT NULL,
  recommended_action TEXT,
  affected_record_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RESOLVED','DISMISSED')),
  first_detected_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_detected_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  resolved_at TEXT,
  resolved_by TEXT REFERENCES users(id),
  resolution_notes TEXT,
  generator_type TEXT NOT NULL CHECK (generator_type IN ('RULE','STATISTICAL','AI')),
  generator_version TEXT
);
CREATE INDEX idx_anomalies_status ON anomalies(status);
CREATE INDEX idx_anomalies_type ON anomalies(finding_type);
CREATE INDEX idx_anomalies_severity ON anomalies(severity);

-- =========================================================================
-- audit log (append-only)
-- =========================================================================
CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id),
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  previous_values TEXT,
  new_values TEXT,
  reason TEXT,
  timestamp TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  request_correlation_id TEXT
);
CREATE INDEX idx_audit_log_entity ON audit_log(entity_type, entity_id);
CREATE INDEX idx_audit_log_user ON audit_log(user_id);
CREATE INDEX idx_audit_log_timestamp ON audit_log(timestamp);

-- =========================================================================
-- background job run tracking (drives dashboard "data freshness" panel)
-- =========================================================================
CREATE TABLE job_runs (
  job_name TEXT PRIMARY KEY,
  last_run_at TEXT,
  last_success_at TEXT,
  last_status TEXT,
  last_error TEXT,
  last_detail TEXT
);
