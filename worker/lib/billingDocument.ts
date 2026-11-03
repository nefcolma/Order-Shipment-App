/**
 * The fixed text on a Smart invoice, copied from the real Odoo invoices the
 * owner sent as samples (INV/2026/019xx, 2026-10-20). Constants rather than
 * settings, following the precedent of the sender block in
 * bulkShippingReport.ts: it is the business's own fixed information, not
 * derivable from order data. Sent to the frontend with every invoice so the
 * on-screen view and the PDF can never show different text.
 */
export const BILLING_DOCUMENT = {
  seller: { name: "UPD Urns", lines: ["2441 Elm Grove Rd", "Wylie TX 75098", "United States"] },
  // Every Smart location is billed to the same head-office address.
  customerAddressLines: ["1900 Saint James PL STE 300", "Houston TX 77056", "United States"],
  paymentAccount: "4532",
  paymentTerms: "45 Days",
  footer: "(800) 590-4133 contact@updurns.com http://updurns.com",
} as const;

export type BillingDocument = typeof BILLING_DOCUMENT;
