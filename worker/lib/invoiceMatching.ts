import type { Order, OrderCategory } from "../db/types";
import { extractLastName } from "./nameParsing";

export type MatchConfidence = "CONFIRMED" | "SUGGESTED" | "UNMATCHED";

export interface InvoiceMatchResult {
  contractNumber: string | null;
  orderId: string | null;
  matchConfidence: MatchConfidence;
}

export type CandidateOrder = Pick<
  Order,
  "id" | "contract_number" | "category" | "purchaser_name" | "shipping_recipient_name" | "shipping_recipient_source" | "beneficiary_last_name"
>;

const NO_MATCH: InvoiceMatchResult = { contractNumber: null, orderId: null, matchConfidence: "UNMATCHED" };

// Real convention confirmed against production Odoo data, e.g.
// "8500000152225 - 08/28/2026\n" — a Smart/Legacy Contract Number
// (12-13 digits in every real sample seen) followed by " - " and a date.
const CONTRACT_NUMBER_LINE_PATTERN = /^(\d{10,14})\s*-\s*\d{1,2}\/\d{1,2}\/\d{2,4}/;

/**
 * Every Order Number an invoice bills, from ALL of its line names. A weekly
 * per-location invoice lists dozens of orders, each as "{Order Number} -
 * {MM/DD/YYYY}" on 2-3 lines (and a handling-fee line carries it on its second
 * line: "Handling Fee - Smarts\n8371000155559 - 10/12/2026"), so this scans for
 * the pattern anywhere in a name rather than only at its start. Lines like
 * "8371000155559 - Address Correction Fee" (no date) are deliberately not
 * matched — the same order always has its dated lines too.
 */
const CONTRACT_NUMBER_ANYWHERE = /(?<!\d)(\d{10,14})\s*-\s*\d{1,2}\/\d{1,2}\/\d{2,4}/g;

export function extractContractNumbers(lineNames: string[]): string[] {
  const found = new Set<string>();
  for (const name of lineNames) {
    for (const m of (name ?? "").matchAll(CONTRACT_NUMBER_ANYWHERE)) found.add(m[1]!);
  }
  return [...found];
}

export function parseContractNumberFromLineName(name: string): string | null {
  const match = name.trim().match(CONTRACT_NUMBER_LINE_PATTERN);
  return match?.[1] ?? null;
}

/**
 * Tier 1 (reliable): every one of an invoice's line items either doesn't
 * parse or agrees on the same Contract Number. If they agree on exactly
 * one, that's a clean match. Real "Combined" invoices (multiple orders
 * billed together) fail this on purpose — their line items don't reliably
 * carry a Contract Number at all (verified against a real 5-order combined
 * invoice: every line showed identical generic name/address text) — those
 * fall through to Tier 2 below.
 */
export function matchInvoiceByLineItems(lineNames: string[], localOrdersByContract: Map<string, CandidateOrder>): InvoiceMatchResult {
  const found = new Set(lineNames.map(parseContractNumberFromLineName).filter((n): n is string => n !== null));
  if (found.size !== 1) return NO_MATCH;
  const contractNumber = [...found][0]!;
  const order = localOrdersByContract.get(contractNumber);
  return { contractNumber, orderId: order?.id ?? null, matchConfidence: order ? "CONFIRMED" : "UNMATCHED" };
}

/**
 * Tier 2 (best-effort suggestion, 2026-09-03 explicit user request: "try
 * total amount + customer name, but let us edit that field"). Only ever
 * fires for the single-order case Tier 1 missed for some other reason
 * (e.g. a line description that didn't follow the usual convention) — a
 * genuinely combined, multi-order invoice has no single `order_id` to
 * assign (the schema is one invoice -> one order), so rather than pick an
 * arbitrary member of the group, this deliberately stays UNMATCHED and
 * leaves it for a human to resolve via the manual edit endpoint. Never
 * guesses among several equally-plausible single-order candidates either.
 */
export function suggestInvoiceMatchByAmount(
  invoice: { amountTotal: number; partnerName: string | null },
  candidateOrders: CandidateOrder[],
  pricePerOrderByCategory: Partial<Record<OrderCategory, number>>,
): InvoiceMatchResult {
  const partnerNameUpper = (invoice.partnerName ?? "").toUpperCase();
  if (!partnerNameUpper) return NO_MATCH;

  const singleOrderMatches: CandidateOrder[] = [];
  for (const category of ["SMART", "LEGACY"] as const) {
    const perOrder = pricePerOrderByCategory[category];
    if (!perOrder || perOrder <= 0) continue;
    // Only interested in the n=1 case here — see the doc comment above for
    // why a real multi-order group is left for a human instead of guessed.
    if (Math.abs(invoice.amountTotal - perOrder) > 0.01) continue;

    for (const o of candidateOrders) {
      if (o.category === category && partnerNameUpper.includes(extractLastName(o))) {
        singleOrderMatches.push(o);
      }
    }
  }

  // Exactly one plausible single-order candidate across both categories —
  // anything else (none, or several with the same amount + a matching
  // name) is a real ambiguity, not a guessable answer.
  if (singleOrderMatches.length !== 1) return NO_MATCH;
  const order = singleOrderMatches[0]!;
  return { contractNumber: order.contract_number, orderId: order.id, matchConfidence: "SUGGESTED" };
}
