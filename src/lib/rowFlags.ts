/**
 * Why a Shipments row is highlighted burgundy (one colour, one legend — see PartialOrEditedLegend):
 *  - it is a partial shipment: one part of the order already shipped while another is still pending (the book/urn
 *    case), so it legitimately appears under both For Shipping and Shipped; or
 *  - its delivery address was edited inside the app after the order was loaded (`address_edited_at`, set by the edit
 *    dialog and by applying an uploaded address from a name/address review); or
 *  - its recipient name was edited the same way (`recipient_name_edited_at`, 2026-11-09) — such a row also carries the
 *    "Check label name" tag.
 *
 * Shared by the staff Shipments page and its Smart Access mirror so the two can never disagree about which rows count.
 */
export interface FlaggableRow {
  isSplitShipment?: boolean;
  address_edited_at?: string | null;
  recipient_name_edited_at?: string | null;
}

export function isPartialOrEdited(row: FlaggableRow): boolean {
  return Boolean(row.isSplitShipment) || Boolean(row.address_edited_at) || Boolean(row.recipient_name_edited_at);
}
