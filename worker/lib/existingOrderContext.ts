import type { Kysely } from "kysely";
import { chunk } from "../db/batch";
import type { Database } from "../db/types";

/**
 * Everything staff need to recognise the order that is ALREADY in the system
 * when an uploaded CET row repeats its Order Number (2026-10-15 request: even
 * when the duplicate is identical, show which existing order it collided with,
 * so the full context is on screen instead of just "already registered").
 *
 * Used by the CET import result and by the per-batch issues view, so the two
 * can never describe the same existing order differently.
 */
export interface ExistingOrderContext {
  orderId: string;
  contractNumber: string;
  /** Ship To name as the Shipments page shows it (Legacy_ prefix for Legacy orders). */
  name: string;
  purchaserName: string | null;
  /** One line: "street[, secondary], city, ST zip". */
  address: string;
  saleDate: string | null;
  saleEntryDate: string;
  category: "SMART" | "LEGACY" | null;
  orderStatus: string;
  /** Soft-deleted/soft-cancelled orders are hidden from Shipments (see softDeleteKind). */
  deleted: boolean;
  softDeleteKind: "DELETED" | "CANCELLED" | null;
  importMode: string;
  /** The upload (or manual entry) that created the order, and when. */
  importedFrom: string | null;
  importedAt: string | null;
  /** The most recent shipment, if any. */
  trackingNumber: string | null;
  carrier: string | null;
  shippedOn: string | null;
  shipmentCount: number;
}

function formatAddress(o: {
  primary_street_address: string | null;
  secondary_address: string | null;
  city: string | null;
  state: string;
  zip: string | null;
}): string {
  const street = [o.primary_street_address, o.secondary_address]
    .map((p) => (p ?? "").trim())
    .filter(Boolean)
    .join(", ");
  const stateZip = [o.state, (o.zip ?? "").trim()].filter(Boolean).join(" ");
  return [street, (o.city ?? "").trim(), stateZip].filter(Boolean).join(", ");
}

/**
 * Loads the context for each Contract Number that already has an order.
 * Chunked at 50 because D1 breaks at ~100 bound parameters (see CLAUDE.md,
 * "D1 bound-parameter ceiling"); a contract number with no order simply has no
 * entry in the returned map.
 */
export async function loadExistingOrderContext(
  db: Kysely<Database>,
  contractNumbers: string[],
): Promise<Map<string, ExistingOrderContext>> {
  const result = new Map<string, ExistingOrderContext>();
  const unique = [...new Set(contractNumbers.filter((n) => n))];

  const orderIdByContract = new Map<string, string>();
  for (const group of chunk(unique, 50)) {
    if (group.length === 0) continue;
    const orders = await db
      .selectFrom("orders")
      .leftJoin("import_batches", "import_batches.id", "orders.source_import_batch_id")
      .select([
        "orders.id",
        "orders.contract_number",
        "orders.shipping_recipient_name",
        "orders.purchaser_name",
        "orders.primary_street_address",
        "orders.secondary_address",
        "orders.city",
        "orders.state",
        "orders.zip",
        "orders.sale_date",
        "orders.sale_entry_date",
        "orders.category",
        "orders.order_status",
        "orders.deleted_at",
        "orders.soft_delete_kind",
        "orders.import_mode",
        "import_batches.original_filename",
        "import_batches.uploaded_at",
      ])
      .where("orders.contract_number", "in", group)
      .execute();

    for (const o of orders) {
      orderIdByContract.set(o.contract_number, o.id);
      result.set(o.contract_number, {
        orderId: o.id,
        contractNumber: o.contract_number,
        name: o.category === "LEGACY" ? `Legacy_${o.shipping_recipient_name}` : o.shipping_recipient_name,
        purchaserName: o.purchaser_name,
        address: formatAddress(o),
        saleDate: o.sale_date,
        saleEntryDate: o.sale_entry_date,
        category: o.category,
        orderStatus: o.order_status,
        deleted: o.deleted_at !== null,
        softDeleteKind: o.soft_delete_kind,
        importMode: o.import_mode,
        importedFrom: o.original_filename,
        importedAt: o.uploaded_at,
        trackingNumber: null,
        carrier: null,
        shippedOn: null,
        shipmentCount: 0,
      });
    }
  }

  // Latest shipment per order (an order can have more than one).
  const contractByOrderId = new Map([...orderIdByContract].map(([contract, id]) => [id, contract]));
  for (const group of chunk([...contractByOrderId.keys()], 50)) {
    if (group.length === 0) continue;
    const shipments = await db
      .selectFrom("shipments")
      .select(["order_id", "tracking_number", "carrier", "label_created_at"])
      .where("order_id", "in", group)
      .orderBy("label_created_at", "desc")
      .execute();
    for (const s of shipments) {
      const contract = contractByOrderId.get(s.order_id);
      const ctx = contract ? result.get(contract) : undefined;
      if (!ctx) continue;
      if (ctx.shipmentCount === 0) {
        ctx.trackingNumber = s.tracking_number;
        ctx.carrier = s.carrier;
        ctx.shippedOn = s.label_created_at ? s.label_created_at.slice(0, 10) : null;
      }
      ctx.shipmentCount++;
    }
  }

  return result;
}
