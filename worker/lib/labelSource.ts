/**
 * Is an EasyPost label one of Smart's, or a retail UPD Urns web-store label?
 *
 * Both businesses buy labels in the same EasyPost account, often from the same
 * sender ("UPD URNS- WYLIE"). A label is auto-linked to an order by recipient
 * surname + delivery address only (matchOrderForRecipient), so when a Smart
 * customer also buys something from the web store and it ships to the same
 * house, the retail label matched their Smart order. Real case 2026-12-07:
 * order 8471000159012 got FedEx 860101510961, reference
 * "167100001500 - TX/OUT/74294" (a web-store order), and Logistics had to
 * revert it by hand.
 *
 * Odoo writes the reference as "<source document> - <warehouse>/OUT/<n>".
 * Measured on every label of 2026-11-28..12-08 (635): all 299 Smart labels the
 * app linked had a sale-order source "S<digits>" (warehouse GW) or no reference
 * at all (bought directly as "SMART CREMATION"); all 312 retail labels had
 * another source ("#107021", "167100001500", "UPD-848947"; warehouse TX).
 *
 * So a label is treated as NOT Smart when it carries a reference that is not
 * an "S<digits>" sale order — unless the reference contains the order's own
 * Order Number (a label someone bought by hand and referenced with it). An
 * empty reference stays allowed. A skipped label is simply not auto-linked:
 * staff can still type its tracking number on the Shipped tab.
 */
const ODOO_REFERENCE = /^\s*([^\s]+)\s*-\s*[A-Za-z0-9]+\/OUT\//;
const SMART_SALE_ORDER = /^S\d+$/i;

export function isNonSmartLabel(reference: string | null | undefined, contractNumber?: string | null): boolean {
  const ref = (reference ?? "").trim();
  if (!ref) return false;
  const cn = (contractNumber ?? "").trim();
  if (cn && ref.includes(cn)) return false;
  const m = ODOO_REFERENCE.exec(ref);
  if (m?.[1] && SMART_SALE_ORDER.test(m[1])) return false;
  return true;
}
