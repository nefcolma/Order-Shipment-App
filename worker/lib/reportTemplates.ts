import type { Order } from "../db/types";
import type { ReportColumn } from "./reportEngine";

/**
 * PLACEHOLDER templates. The spec explicitly leaves the 4 reports' exact
 * names/columns/sorting/grouping/format as an open business decision (spec
 * §23 item 146) — "development can begin with placeholders... at least one
 * template will be the hold-qualified shipping list." These four are
 * reasonable placeholder shapes for a shipping-ops workflow; swap their
 * `columns` arrays once the business confirms the real report definitions —
 * nothing about batch generation or file writing needs to change.
 */

export interface ReportTemplate {
  key: "REPORT_1" | "REPORT_2" | "REPORT_3" | "REPORT_4";
  title: string;
  columns: ReportColumn<Order>[];
}

const contractNumber: ReportColumn<Order> = { header: "Contract Number", value: (o) => o.contract_number };
const state: ReportColumn<Order> = { header: "State", value: (o) => o.state };
const recipientName: ReportColumn<Order> = { header: "Recipient Name", value: (o) => o.shipping_recipient_name };
const streetAddress: ReportColumn<Order> = { header: "Street Address", value: (o) => o.primary_street_address ?? "" };
const secondaryAddress: ReportColumn<Order> = { header: "Secondary Address", value: (o) => o.secondary_address ?? "" };
const city: ReportColumn<Order> = { header: "City", value: (o) => o.city ?? "" };
const zip: ReportColumn<Order> = { header: "Zip", value: (o) => o.zip ?? "" };
const phone: ReportColumn<Order> = { header: "Phone", value: (o) => o.primary_phone_raw ?? "" };

export const REPORT_1_QUALIFIED_SHIPPING_LIST: ReportTemplate = {
  key: "REPORT_1",
  title: "Qualified Shipping List",
  columns: [
    contractNumber,
    state,
    { header: "Sale Entry Date", value: (o) => o.sale_entry_date },
    { header: "Hold Days Applied", value: (o) => o.hold_days_applied },
    { header: "Eligible Ship Date", value: (o) => o.eligible_ship_at?.slice(0, 10) ?? "" },
    recipientName,
    { header: "Recipient Source", value: (o) => o.shipping_recipient_source },
    streetAddress,
    secondaryAddress,
    city,
    zip,
    phone,
    { header: "Email", value: (o) => o.email_raw ?? "" },
    { header: "Purchaser Name", value: (o) => o.purchaser_name ?? "" },
    { header: "Beneficiary Name", value: (o) => o.beneficiary_name ?? "" },
    // Every order in a generated batch becomes BATCHED as part of this same
    // operation — hardcode rather than read o.order_status, which still
    // holds the pre-transition READY_TO_SHIP value at report-generation
    // time (reports are built from the eligible-orders snapshot *before*
    // the atomic commit that flips their status).
    { header: "Order Status", value: () => "BATCHED" },
  ],
};

export const REPORT_2_STATE_SUMMARY: ReportTemplate = {
  key: "REPORT_2",
  title: "By-State Summary",
  columns: [state, contractNumber, recipientName, city, zip],
};

export const REPORT_3_ADDRESS_SHEET: ReportTemplate = {
  key: "REPORT_3",
  title: "Contact and Address Sheet",
  columns: [contractNumber, recipientName, streetAddress, secondaryAddress, city, state, zip, phone],
};

export const REPORT_4_BATCH_MANIFEST: ReportTemplate = {
  key: "REPORT_4",
  title: "Batch Manifest",
  columns: [
    contractNumber,
    recipientName,
    state,
    { header: "Tracking Number", value: () => "" },
    { header: "Carrier", value: () => "" },
  ],
};

export const REPORT_TEMPLATES: ReportTemplate[] = [
  REPORT_1_QUALIFIED_SHIPPING_LIST,
  REPORT_2_STATE_SUMMARY,
  REPORT_3_ADDRESS_SHEET,
  REPORT_4_BATCH_MANIFEST,
];
