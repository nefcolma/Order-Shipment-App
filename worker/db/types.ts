import type { Generated, Insertable, Selectable, Updateable } from "kysely";

type Bool = 0 | 1;
type ISODate = string;

export interface UsersTable {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  role: "OPERATIONS" | "ADMIN";
  // NULL for everyone except the restricted Billing profile — see
  // migrations/0022_user_access_profile.sql. Generated<> so the many existing
  // insert sites (bootstrap, register, admin Users) don't have to mention it.
  access_profile: Generated<"BILLING" | null>;
  active: Generated<Bool>;
  last_login_at: string | null;
  created_at: Generated<ISODate>;
  updated_at: Generated<ISODate>;
}

export interface SessionsTable {
  id: string;
  user_id: string;
  created_at: Generated<ISODate>;
  expires_at: ISODate;
  ip_address: string | null;
  user_agent: string | null;
}

export interface LoginAttemptsTable {
  id: string;
  email: string;
  success: Bool;
  ip_address: string | null;
  attempted_at: Generated<ISODate>;
}

export type HoldRuleState = "AZ" | "OR" | "TX" | "WA" | "CA" | "FL" | "NV";

export interface HoldRulesTable {
  id: string;
  state: string;
  nominal_business_days: number;
  allowed_variance_days: Generated<number>;
  effective_from: ISODate;
  effective_to: ISODate | null;
  active: Generated<Bool>;
  created_by: string | null;
  updated_by: string | null;
  created_at: Generated<ISODate>;
  updated_at: Generated<ISODate>;
}

export type ImportMode = "OPERATIONAL" | "HISTORICAL_BACKFILL";
export type OrderCategory = "SMART" | "LEGACY";
export type ImportBatchStatus =
  | "UPLOADED"
  | "VALIDATING"
  | "REJECTED"
  | "IMPORTED"
  | "IMPORTED_WITH_WARNINGS"
  | "FAILED";

export interface ImportBatchesTable {
  id: string;
  import_mode: ImportMode;
  original_filename: string;
  file_hash: string;
  storage_location: string;
  uploaded_by: string;
  uploaded_at: Generated<ISODate>;
  status: ImportBatchStatus;
  total_rows: Generated<number>;
  imported_rows: Generated<number>;
  duplicate_rows: Generated<number>;
  error_rows: Generated<number>;
  immediate_queue_rows: Generated<number>;
  held_rows: Generated<number>;
  prior_batch_id: string | null;
  completed_at: string | null;
  category: OrderCategory | null;
}

export type OrderStatus =
  | "ON_HOLD"
  | "READY_TO_SHIP"
  | "BATCHED"
  | "LABEL_CREATED"
  | "IN_TRANSIT"
  | "DELIVERED"
  | "HISTORICAL_UNRECONCILED"
  | "DELIVERY_EXCEPTION"
  | "ADDRESS_CHANGE_REQUIRED"
  | "RETURN_TO_SENDER"
  | "CANCELED";

export interface OrdersTable {
  id: string;
  contract_number: string;

  sale_date: string | null;
  sale_entry_date: string;

  purchaser_name: string | null;
  primary_street_address: string | null;
  secondary_address: string | null;
  city: string | null;
  state_raw: string | null;
  state: string;
  zip: string | null;

  primary_phone_raw: string | null;
  primary_phone_normalized: string | null;
  email_raw: string | null;
  email_normalized: string | null;

  beneficiary_name: string | null;
  beneficiary_last_name: string | null;
  beneficiary_first_name: string | null;
  beneficiary_middle_name: string | null;
  beneficiary_prefix: string | null;

  sales_type_cd: string | null;
  sales_status_cd: string | null;
  sales_need_type_cd: string | null;
  special_comments: string | null;

  shipping_recipient_name: string;
  shipping_recipient_source: "PURCHASER" | "BENEFICIARY" | "MANUAL";

  hold_rule_id: string | null;
  hold_days_applied: Generated<number>;
  hold_override_days: number | null;
  hold_override_reason: string | null;
  hold_override_by: string | null;
  hold_override_at: string | null;

  eligible_ship_at: ISODate;
  queue_entered_at: string | null;

  order_status: OrderStatus;

  import_mode: ImportMode;
  source_import_batch_id: string;
  source_row_number: number;
  raw_source_row: string;
  category: OrderCategory | null;

  active_shipping_batch_id: string | null;

  // Manual staff-set marker — no real billing/invoice system exists yet
  // (Milestone 7 isn't built). NULL means nobody has set it yet.
  invoice_sent: "YES" | "NO" | null;

  // Reversible "soft delete" (migration 0011) — deleted_at IS NOT NULL means
  // the order is hidden from every normal staff view (For Shipping/Shipped/
  // Removed-Cancelled, Dashboard counts, the customer /track lookup,
  // auto-link/batching candidate queries) but not actually destroyed;
  // restorable from the Deleted Orders admin page. Separate from the
  // existing, permanent, ADMIN-only hard DELETE endpoint. Generated<> (like
  // created_at/updated_at above) rather than a plain nullable type, unlike
  // every other nullable order field in this interface — deliberately, since
  // this is metadata bolted on after the fact that no order-creation path
  // (CET import, Masterlist backfill, ...) should ever need to set; SQLite
  // already defaults an omitted nullable column to NULL with no explicit
  // DEFAULT clause needed, so this just reflects real insert behavior.
  deleted_at: Generated<string | null>;
  deleted_by: Generated<string | null>;
  deleted_reason: Generated<string | null>;
  // 'DELETED' (Delete button — hidden everywhere, restorable from Deleted
  // Orders) vs 'CANCELLED' (Cancel button — same reversible mechanism, but
  // surfaced in Shipments' existing Removed/Cancelled tab instead, per
  // explicit user instruction not to invent a second "cancelled" concept
  // living apart from the one already there). Migration 0012.
  soft_delete_kind: Generated<"DELETED" | "CANCELLED" | null>;

  // Non-null (the 2-letter state code) while this order was imported for a
  // state with no active hold_rules row yet — blocks it from ever shipping
  // (both the midnight release Cron and the manual Hold/Release dropdown
  // check this) until an admin sets that state's hold period, at which
  // point it's cleared back to null and the order's real hold_days_applied/
  // eligible_ship_at/hold_rule_id get computed for the first time. Same
  // Generated<> reasoning as the soft-delete columns above: only the CET
  // import path (worker/routes/imports.ts) and the hold-rule-resolution
  // endpoint (worker/routes/admin/holdRules.ts) ever need to think about
  // this column; every other order-creation path can safely omit it.
  // Migration 0013.
  pending_hold_rule_state: Generated<string | null>;

  // Manual per-order correction for the Shipped tab's Combined/Individual
  // column, set only by the new "Add Order" page (worker/routes/orders.ts,
  // POST /orders) when staff override the live-detected suggestion. Same
  // Generated<> reasoning as the soft-delete/pending-hold-rule columns
  // above — every other order-creation path (CET import, Masterlist
  // backfill) can safely omit it and gets NULL, which means "keep
  // computing this live" (worker/routes/shipmentsDashboard.ts's existing
  // tracking-number-sharing / address+name+day logic, unchanged).
  // Deliberately NOT consulted by shippingBatches.ts's real report-
  // generation grouping — see migrations/0018_order_combined_override.sql.
  combined_override: Generated<"COMBINED" | "INDIVIDUAL" | null>;
  // When the delivery address was last edited inside the app (migration 0025) — set by the edit-address dialog and by
  // a name/address review that applies an uploaded address; NULL for an order never edited here. Drives the burgundy
  // "edited address" row highlight on the Shipments tables. Generated<> for the same reason as the columns above: no
  // insert path has to know about it.
  address_edited_at: Generated<string | null>;
  // Same idea for the shipping recipient name (migration 0026): set by the edit-name dialog and by a review that applies
  // an uploaded name. Drives the same highlight plus a "Check label name" tag for Logistics.
  recipient_name_edited_at: Generated<string | null>;
  /** Set when staff changed the Expected Ship Date by hand (migration 0028); drives the "Date changed" tag. */
  ship_date_changed_at: Generated<string | null>;
  /** eligible_ship_at as it was before the FIRST manual change — the original date (migration 0028). */
  ship_date_previous: Generated<string | null>;

  created_at: Generated<ISODate>;
  updated_at: Generated<ISODate>;
}

export type ImportIssueCode =
  | "MISSING_REQUIRED_FIELD"
  | "INVALID_DATE"
  | "INVALID_STATE"
  | "NO_HOLD_RULE"
  | "INVALID_ZIP"
  | "DUPLICATE_IN_FILE"
  | "DUPLICATE_EXISTING_ORDER"
  | "CONFLICTING_DUPLICATE"
  | "FILE_SCHEMA_MISMATCH"
  | "UNSAFE_FILE"
  | "LATE_ORDER_RECEIVED"
  // 2026-10-14: a duplicate Order Number whose NAME differs from the one on
  // file. incoming_value holds the discarded row's names/address (JSON, see
  // worker/lib/nameConflicts.ts) and existing_order_id the order it collides
  // with, so staff can choose which to keep.
  | "DUPLICATE_NAME_CONFLICT";

export interface ImportIssuesTable {
  id: string;
  import_batch_id: string;
  row_number: number;
  contract_number: string | null;
  field_name: string | null;
  issue_code: ImportIssueCode;
  severity: "LOW" | "MEDIUM" | "HIGH";
  message: string;
  incoming_value: string | null;
  existing_order_id: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution_notes: string | null;
  created_at: Generated<ISODate>;
}

export interface ShippingBatchesTable {
  id: string;
  batch_number: string;
  business_date: string;
  status: "GENERATING" | "COMPLETE" | "FAILED" | "VOIDED";
  generated_by: string;
  generated_at: Generated<ISODate>;
  report_version: Generated<number>;
  order_count: Generated<number>;
  idempotency_key: string | null;
  voided_at: string | null;
  voided_by: string | null;
  void_reason: string | null;
  // 'RESERVED' (default, migration 0019): a real batch that reserved
  // READY_TO_SHIP orders (order_status -> BATCHED). 'TODAYS_SHIPPED': an
  // on-demand log entry for a "today's already-shipped orders" report
  // download (worker/routes/shippingBatches.ts's todays-report path) —
  // never touches orders.order_status/active_shipping_batch_id at all.
  source: Generated<"RESERVED" | "TODAYS_SHIPPED">;
}

export interface ShippingBatchOrdersTable {
  shipping_batch_id: string;
  order_id: string;
  added_at: Generated<ISODate>;
}

export type ReportTemplateKey = "SMART_INDIVIDUAL" | "SMART_COMBINED" | "LEGACY_INDIVIDUAL" | "LEGACY_COMBINED";

export interface ReportFilesTable {
  id: string;
  shipping_batch_id: string;
  // Free TEXT column at the DB layer (see migration 0004) — validated here
  // instead, since this categorization has already changed once.
  template_key: ReportTemplateKey | (string & {});
  version: Generated<number>;
  // Free TEXT column at the DB layer (see migration 0019) — "XLSX" is the
  // historical value on rows generated before 2026-09-15; new rows are
  // always "XLS" (real bulk-shipping reports switched to the older BIFF8
  // format since Odoo can't read the newer OOXML one).
  format: "XLSX" | "XLS" | "CSV";
  storage_location: string;
  checksum: string;
  row_count: Generated<number>;
  generated_by: string;
  generated_at: Generated<ISODate>;
}

export type NormalizedShipmentStatus =
  | "NOT_CREATED"
  | "LABEL_CREATED"
  | "PRE_TRANSIT"
  | "IN_TRANSIT"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "DELIVERY_EXCEPTION"
  | "ADDRESS_CHANGE_REQUIRED"
  | "RETURN_TO_SENDER"
  | "CANCELED"
  | "UNKNOWN";

export interface ShipmentsTable {
  id: string;
  order_id: string;
  shipping_batch_id: string | null;
  provider: Generated<string>;
  provider_shipment_id: string | null;
  provider_tracker_id: string | null;
  carrier: string | null;
  tracking_number: string | null;
  normalized_status: Generated<NormalizedShipmentStatus>;
  provider_status: string | null;
  label_created_at: string | null;
  shipped_at: string | null;
  delivered_at: string | null;
  return_to_sender: Generated<Bool>;
  address_change_required: Generated<Bool>;
  address_change_acknowledged_at: string | null;
  address_change_acknowledged_by: string | null;
  provider_detail: string | null;
  sync_stale: Generated<Bool>;
  last_synced_at: string | null;
  sync_flag: "NEW" | "UPDATED" | null;
  // Per-package note (migration 0021) — e.g. "2 BOOKS" on a re-send. Read
  // first by the urn counts, falling back to the order's own Remarks.
  remarks: Generated<string | null>;
  created_at: Generated<ISODate>;
  updated_at: Generated<ISODate>;
}

export interface ShipmentEventsTable {
  id: string;
  shipment_id: string;
  provider_event_id: string | null;
  event_type: string | null;
  provider_status: string | null;
  normalized_status: string | null;
  event_time: ISODate;
  received_at: Generated<ISODate>;
  raw_payload: string | null;
}

export interface InvoicesTable {
  id: string;
  invoice_number: string;
  contract_number: string | null;
  order_id: string | null;
  invoice_date: string | null;
  amount: number | null;
  currency: Generated<string>;
  source_import_batch_id: string | null;
  reconciliation_status: Generated<"PENDING" | "MATCHED" | "DISCREPANCY" | "RESOLVED">;
  odoo_record_id: number | null;
  match_confidence: "CONFIRMED" | "SUGGESTED" | "UNMATCHED" | null;
  created_at: Generated<ISODate>;
}

/** One row per (Odoo invoice, order it bills) — see migrations/0024_odoo_invoice_orders.sql. */
export interface OdooInvoiceOrdersTable {
  odoo_invoice_id: number;
  order_id: string;
  invoice_number: string;
  invoice_date: string | null;
  contract_number: string;
  created_at: Generated<ISODate>;
}

/** Labels a person took off an order, so automatic linking never puts them back (migration 0027). */
export interface ShipmentLinkExclusionsTable {
  id: string;
  order_id: string;
  provider_tracker_id: string | null;
  tracking_number: string | null;
  created_by: string | null;
  created_at: Generated<ISODate>;
}

export interface PaymentStatusSnapshotsTable {
  id: string;
  order_id: string | null;
  invoice_id: string | null;
  odoo_record_id: string | null;
  raw_odoo_status: string | null;
  normalized_payment_status:
    | "UNKNOWN"
    | "UNPAID"
    | "PARTIALLY_PAID"
    | "PAID"
    | "OVERDUE"
    | "CANCELED"
    | "REVERSED"
    | null;
  amount_due: number | null;
  amount_paid: number | null;
  synced_at: Generated<ISODate>;
}

export interface ReconciliationFindingsTable {
  id: string;
  finding_type: string;
  order_id: string | null;
  invoice_id: string | null;
  severity: "LOW" | "MEDIUM" | "HIGH";
  message: string;
  status: Generated<"OPEN" | "RESOLVED" | "DISMISSED">;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution_notes: string | null;
  created_at: Generated<ISODate>;
}

export interface AnomaliesTable {
  id: string;
  finding_type: string;
  scope: string | null;
  severity: "LOW" | "MEDIUM" | "HIGH";
  confidence: number | null;
  title: string;
  explanation: string | null;
  evidence: string;
  recommended_action: string | null;
  affected_record_count: Generated<number>;
  status: Generated<"OPEN" | "RESOLVED" | "DISMISSED">;
  first_detected_at: Generated<ISODate>;
  last_detected_at: Generated<ISODate>;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution_notes: string | null;
  generator_type: "RULE" | "STATISTICAL" | "AI";
  generator_version: string | null;
}

export interface AuditLogTable {
  id: string;
  user_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  previous_values: string | null;
  new_values: string | null;
  reason: string | null;
  timestamp: Generated<ISODate>;
  request_correlation_id: string | null;
}

export interface SmartChargesTable {
  id: string;
  sort_order: number;
  label: string;
  amount: number | null;
  is_header: Generated<Bool>;
  // Non-null only for the rows the bulk shipping report reads by code
  // (worker/lib/bulkShippingReport.ts) — sku is the fixed catalog SKU
  // printed on the report; code is the stable lookup key so renaming
  // `label` never breaks that lookup. Both null for ordinary fee rows.
  sku: string | null;
  code: string | null;
  updated_at: Generated<ISODate>;
  updated_by: string | null;
}

export interface CustomersTable {
  id: string;
  email: string;
  password_hash: string;
  name: string | null;
  active: Generated<Bool>;
  last_login_at: string | null;
  created_at: Generated<ISODate>;
  updated_at: Generated<ISODate>;
}

export interface CustomerSessionsTable {
  id: string;
  customer_id: string;
  created_at: Generated<ISODate>;
  expires_at: ISODate;
  ip_address: string | null;
  user_agent: string | null;
}

export interface CustomerLoginAttemptsTable {
  id: string;
  email: string;
  success: Bool;
  ip_address: string | null;
  attempted_at: Generated<ISODate>;
}

// "Smart Access" — a read-only, shared-password entry into staff's own
// Home/Shipments Dashboard data (no per-person identity, unlike the
// customer portal above). See migration 0010_smart_access.sql.
export interface SmartAccessSessionsTable {
  id: string;
  created_at: Generated<ISODate>;
  expires_at: ISODate;
  ip_address: string | null;
  user_agent: string | null;
}

export interface SmartAccessLoginAttemptsTable {
  id: string;
  success: Bool;
  ip_address: string | null;
  attempted_at: Generated<ISODate>;
}

export interface CustomerOrderLinksTable {
  customer_id: string;
  order_id: string;
  verification_method: Generated<string>;
  linked_at: Generated<ISODate>;
}

export interface TrackLookupAttemptsTable {
  id: string;
  contract_number: string;
  success: Bool;
  ip_address: string | null;
  attempted_at: Generated<ISODate>;
}

export interface JobRunsTable {
  job_name: string;
  last_run_at: string | null;
  last_success_at: string | null;
  last_status: string | null;
  last_error: string | null;
  last_detail: string | null;
}

/**
 * One-row cache of the Home/Dashboard summary payload (migration 0016).
 * Recomputed lazily when older than its TTL — see worker/routes/dashboard.ts
 * for why it is not refreshed on the Cron instead.
 */
export interface DashboardCacheTable {
  id: string;
  payload: string;
  computed_at: string;
}

export interface BillingInvoicesTable {
  id: string;
  location_code: string;
  customer_name: string;
  week_start: string;
  week_end: string;
  invoice_date: string;
  due_date: string;
  status: Generated<"DRAFT" | "ISSUED" | "VOID">;
  invoice_number: string | null;
  order_count: Generated<number>;
  total: Generated<number>;
  lines_json: Generated<string>;
  notes: string | null;
  created_by: string | null;
  created_at: Generated<ISODate>;
  updated_at: Generated<ISODate>;
  issued_by: string | null;
  issued_at: string | null;
  voided_by: string | null;
  voided_at: string | null;
  void_reason: string | null;
}

export interface BillingInvoiceShipmentsTable {
  invoice_id: string;
  shipment_id: string;
  order_id: string;
}

export interface BillingCountersTable {
  year: number;
  next_number: number;
}

/** Urn counts loaded from the owner's monthly workbook (migration 0029) — see worker/lib/smartMonthly.ts. */
export interface SmartMonthlyBaselineTable {
  month: string;
  state: string;
  category: "SMART" | "LEGACY";
  grouping: "COMBINED" | "INDIVIDUAL";
  urns: number;
  /** What an urn was billed at that month (migration 0030). */
  urn_price: Generated<number>;
}

/** Urn price really billed for each ship day — see worker/lib/urnPrices.ts. */
export interface UrnPricesTable {
  ship_day: string;
  price: number;
  updated_at: ISODate;
}

export interface SmartRebateYearsTable {
  year: number;
  quarterly_threshold: number;
  /** Last day (YYYY-MM-DD) taken from smart_monthly_baseline; the app counts from the next day. */
  baseline_through: string | null;
  updated_at: ISODate;
  updated_by: string | null;
}

export interface Database {
  users: UsersTable;
  sessions: SessionsTable;
  login_attempts: LoginAttemptsTable;
  hold_rules: HoldRulesTable;
  import_batches: ImportBatchesTable;
  orders: OrdersTable;
  import_issues: ImportIssuesTable;
  shipping_batches: ShippingBatchesTable;
  shipping_batch_orders: ShippingBatchOrdersTable;
  report_files: ReportFilesTable;
  shipments: ShipmentsTable;
  shipment_events: ShipmentEventsTable;
  invoices: InvoicesTable;
  odoo_invoice_orders: OdooInvoiceOrdersTable;
  shipment_link_exclusions: ShipmentLinkExclusionsTable;
  billing_invoices: BillingInvoicesTable;
  billing_invoice_shipments: BillingInvoiceShipmentsTable;
  billing_counters: BillingCountersTable;
  payment_status_snapshots: PaymentStatusSnapshotsTable;
  reconciliation_findings: ReconciliationFindingsTable;
  anomalies: AnomaliesTable;
  audit_log: AuditLogTable;
  job_runs: JobRunsTable;
  customers: CustomersTable;
  customer_sessions: CustomerSessionsTable;
  customer_login_attempts: CustomerLoginAttemptsTable;
  customer_order_links: CustomerOrderLinksTable;
  track_lookup_attempts: TrackLookupAttemptsTable;
  smart_charges: SmartChargesTable;
  smart_access_sessions: SmartAccessSessionsTable;
  smart_access_login_attempts: SmartAccessLoginAttemptsTable;
  dashboard_cache: DashboardCacheTable;
  smart_monthly_baseline: SmartMonthlyBaselineTable;
  smart_rebate_years: SmartRebateYearsTable;
  urn_prices: UrnPricesTable;
}

export type User = Selectable<UsersTable>;
export type NewUser = Insertable<UsersTable>;
export type UserUpdate = Updateable<UsersTable>;

export type Order = Selectable<OrdersTable>;
export type NewOrder = Insertable<OrdersTable>;
export type OrderUpdate = Updateable<OrdersTable>;

export type HoldRule = Selectable<HoldRulesTable>;
export type NewHoldRule = Insertable<HoldRulesTable>;

export type ImportBatch = Selectable<ImportBatchesTable>;
export type NewImportBatch = Insertable<ImportBatchesTable>;

export type ImportIssue = Selectable<ImportIssuesTable>;
export type NewImportIssue = Insertable<ImportIssuesTable>;

export type ShippingBatch = Selectable<ShippingBatchesTable>;
export type Shipment = Selectable<ShipmentsTable>;
export type Anomaly = Selectable<AnomaliesTable>;

export type Customer = Selectable<CustomersTable>;
export type NewCustomer = Insertable<CustomersTable>;
