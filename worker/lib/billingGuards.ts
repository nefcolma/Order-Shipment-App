import type { Kysely } from "kysely";
import type { Database } from "../db/types";

/**
 * The active (DRAFT or ISSUED) billing invoice that covers a shipment, if any.
 * A shipment that is on an invoice must not be deleted or "un-shipped" (that
 * would orphan the invoice's lines and trip the foreign key) — the invoice has
 * to be discarded (draft) or voided (issued) first, which frees the shipment.
 */
export async function findActiveInvoiceForShipment(
  db: Kysely<Database>,
  shipmentId: string,
): Promise<{ id: string; status: string; invoice_number: string | null } | null> {
  const row = await db
    .selectFrom("billing_invoice_shipments as bs")
    .innerJoin("billing_invoices as bi", "bi.id", "bs.invoice_id")
    .select(["bi.id", "bi.status", "bi.invoice_number"])
    .where("bs.shipment_id", "=", shipmentId)
    .executeTakeFirst();
  return row ?? null;
}

/** Same check by order — any of its shipments on an active invoice. */
export async function findActiveInvoiceForOrder(
  db: Kysely<Database>,
  orderId: string,
): Promise<{ id: string; status: string; invoice_number: string | null } | null> {
  const row = await db
    .selectFrom("billing_invoice_shipments as bs")
    .innerJoin("billing_invoices as bi", "bi.id", "bs.invoice_id")
    .select(["bi.id", "bi.status", "bi.invoice_number"])
    .where("bs.order_id", "=", orderId)
    .executeTakeFirst();
  return row ?? null;
}

export function describeInvoice(inv: { status: string; invoice_number: string | null }): string {
  return inv.invoice_number ? `invoice ${inv.invoice_number}` : "a draft invoice";
}
