import type { Kysely } from "kysely";
import type { Database } from "../db/types";
import { dateKeyInZone, zonedMidnightToUtc } from "./centralTime";
import { groupOrdersForShipping } from "./shipmentGrouping";
import {
  BILLING_GO_LIVE_DATE,
  addDays,
  formatBillingAddress,
  isPoBoxAddress,
  isUrnOnlyRemark,
  locationCodeFor,
  type BillableOrder,
  type FeeSchedule,
} from "./billing";

/** Smart Charges rows (by stable `code`) that make up the fee schedule. */
const FEE_CODES: Record<keyof FeeSchedule, string> = {
  prepaid: "SMART_LINE_1",
  urn: "SMART_LINE_2",
  qr: "LEGACY_LINE_3",
  shipping: "SHIPPING_FEE",
  combinedDiscount: "COMBINED_DISCOUNT",
  poBox: "PO_BOX_FEE",
  handling: "HANDLING_FEE",
  bookShipping: "BOOK_SHIPPING_FEE",
  addressCorrection: "ADDRESS_CORRECTION_FEE",
  returnHandling: "RETURN_HANDLING_FEE",
};

export async function loadFeeSchedule(db: Kysely<Database>): Promise<FeeSchedule> {
  const rows = await db.selectFrom("smart_charges").select(["code", "amount"]).where("code", "in", Object.values(FEE_CODES)).execute();
  const byCode = new Map(rows.map((r) => [r.code, r.amount]));
  const missing = (Object.entries(FEE_CODES) as Array<[keyof FeeSchedule, string]>).filter(([, code]) => byCode.get(code) == null);
  if (missing.length > 0) {
    throw new Error(`Smart Charges is missing a price for: ${missing.map(([, code]) => code).join(", ")}.`);
  }
  const out = {} as FeeSchedule;
  for (const [key, code] of Object.entries(FEE_CODES) as Array<[keyof FeeSchedule, string]>) out[key] = byCode.get(code)!;
  return out;
}

/** How far back an unbilled (missed) shipment is still picked up: 8 weeks. */
const LOOKBACK_DAYS = 56;

export interface BillableLoad {
  orders: BillableOrder[];
  /** Every shipment of each order that falls in the window (a re-send is a second shipment). */
  shipmentIdsByOrder: Map<string, string[]>;
  warnings: string[];
}

/**
 * Everything that could go on the invoice for the week ending `weekEnd`:
 * shipments labeled up to the end of that Thursday (Central), as far back as
 * the go-live Friday but at most 8 weeks, that are not already on an active
 * invoice. Looking back (not just to the Friday) is what picks up a late order
 * that missed its own week; each line prints the order's real label date, so
 * it is visible.
 *
 * Orders already marked **Invoice = Yes** are left out (2026-10-23): that flag means the order
 * was invoiced somewhere else — in Odoo (the sync sets it) or on an invoice issued here — so
 * listing it would bill it twice. They are counted in a warning instead of vanishing silently.
 * Combined pairs are still decided over ALL orders, so the partner of an already-invoiced order
 * keeps its Combined status (and its −$3 discount) when it is billed later.
 *
 * `includeInvoiceId` treats that invoice's own shipments as available — used by
 * "Rebuild", which recomputes a draft from scratch.
 */
export async function loadBillableOrders(
  db: Kysely<Database>,
  weekEnd: string,
  opts: { locationCode?: string; includeInvoiceId?: string } = {},
): Promise<BillableLoad> {
  // From the go-live Friday, but never more than LOOKBACK_DAYS before this
  // week's Friday — keeps the scan the same size forever instead of growing
  // by a week of shipments every week.
  const earliest = addDays(weekEnd, -6 - LOOKBACK_DAYS);
  const startIso = zonedMidnightToUtc(earliest > BILLING_GO_LIVE_DATE ? earliest : BILLING_GO_LIVE_DATE).toISOString();
  const endIso = zonedMidnightToUtc(addDays(weekEnd, 1)).toISOString();

  const rows = await db
    .selectFrom("shipments as s")
    .innerJoin("orders as o", "o.id", "s.order_id")
    .select([
      "s.id as shipment_id",
      "s.label_created_at as label_created_at",
      "s.remarks as shipment_remarks",
      "o.id as order_id",
      "o.contract_number",
      "o.category",
      "o.special_comments",
      "o.combined_override",
      "o.shipping_recipient_source",
      "o.beneficiary_last_name",
      "o.purchaser_name",
      "o.shipping_recipient_name",
      "o.primary_street_address",
      "o.secondary_address",
      "o.city",
      "o.state",
      "o.zip",
      "o.sale_date",
      "o.sale_entry_date",
      "o.invoice_sent",
    ])
    .where("s.label_created_at", ">=", startIso)
    .where("s.label_created_at", "<", endIso)
    .where("o.deleted_at", "is", null)
    .where("s.normalized_status", "!=", "RETURN_TO_SENDER")
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("billing_invoice_shipments as b")
            .select("b.shipment_id")
            .whereRef("b.shipment_id", "=", "s.id")
            .$if(Boolean(opts.includeInvoiceId), (q) => q.where("b.invoice_id", "!=", opts.includeInvoiceId!)),
        ),
      ),
    )
    .orderBy("s.label_created_at", "asc")
    .execute();

  const warnings: string[] = [];
  const shipmentIdsByOrder = new Map<string, string[]>();
  const firstRowByOrder = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    const ids = shipmentIdsByOrder.get(r.order_id);
    if (ids) ids.push(r.shipment_id);
    else {
      shipmentIdsByOrder.set(r.order_id, [r.shipment_id]);
      firstRowByOrder.set(r.order_id, r); // earliest shipment gives the label date
    }
  }

  // Combined pairs, decided exactly like the Shipped tab: per category, same
  // address + same order date, in pairs — and a per-order override wins.
  const uncategorized: string[] = [];
  const byCategory = new Map<"SMART" | "LEGACY", Array<(typeof rows)[number]>>();
  for (const r of firstRowByOrder.values()) {
    if (r.category !== "SMART" && r.category !== "LEGACY") {
      if (r.invoice_sent !== "YES") uncategorized.push(r.contract_number); // an invoiced one isn't a billing problem
      continue;
    }
    const list = byCategory.get(r.category) ?? [];
    list.push(r);
    byCategory.set(r.category, list);
  }
  const combinedByOrder = new Map<string, boolean>();
  for (const list of byCategory.values()) {
    for (const g of groupOrdersForShipping(list)) combinedByOrder.set(g.order.order_id, g.isCombined);
  }
  if (uncategorized.length > 0) {
    warnings.push(
      `${uncategorized.length} shipped order(s) have no Smart/Legacy category and were left out: ${uncategorized.slice(0, 5).join(", ")}${uncategorized.length > 5 ? "…" : ""}`,
    );
  }

  const orders: BillableOrder[] = [];
  const alreadyInvoiced = new Set<string>();
  for (const r of firstRowByOrder.values()) {
    if (r.category !== "SMART" && r.category !== "LEGACY") continue;
    const location = locationCodeFor(r.contract_number);
    if (opts.locationCode && location !== opts.locationCode) continue;
    if (r.invoice_sent === "YES") {
      alreadyInvoiced.add(r.order_id);
      continue;
    }
    const override = r.combined_override;
    const isCombined = override === "COMBINED" ? true : override === "INDIVIDUAL" ? false : (combinedByOrder.get(r.order_id) ?? false);
    orders.push({
      orderId: r.order_id,
      contractNumber: r.contract_number,
      category: r.category,
      labelDate: dateKeyInZone(new Date(r.label_created_at!)),
      isCombined,
      isPoBox: isPoBoxAddress(r.primary_street_address, r.secondary_address),
      address: formatBillingAddress(r.primary_street_address, r.secondary_address, r.city, r.state, r.zip),
      isUrnOnly: isUrnOnlyRemark(r.shipment_remarks ?? r.special_comments),
    });
  }
  for (const id of alreadyInvoiced) shipmentIdsByOrder.delete(id);
  if (alreadyInvoiced.size > 0) {
    warnings.push(
      `${alreadyInvoiced.size} order(s) already marked Invoice = Yes (invoiced in Odoo or on an invoice from here) are not in this list. If one of them still has to be billed — for example a re-send — clear its Invoice on the Shipped tab.`,
    );
  }
  if (opts.locationCode) {
    const keep = new Set(orders.map((o) => o.orderId));
    for (const id of [...shipmentIdsByOrder.keys()]) if (!keep.has(id)) shipmentIdsByOrder.delete(id);
  }
  return { orders, shipmentIdsByOrder, warnings };
}
