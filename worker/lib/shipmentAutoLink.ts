import type { Order } from "../db/types";
import { extractLastName } from "./nameParsing";
import { normalizeAddress } from "./shipmentGrouping";
import type { EasyPostAddress } from "./easypost";

// EasyPost's to_address.name is a plain "First [Middle] Last" shipping-label
// name (not the CET's "Last, First Middle" convention that extractLastName
// otherwise parses), so the last name is just its last whitespace-separated
// token — the same fallback extractLastName itself uses when neither the
// beneficiary field nor a comma-formatted purchaser name is available.
function lastNameFromLabelName(name: string): string {
  const parts = name.trim().split(/\s+/);
  return (parts[parts.length - 1] ?? "").toUpperCase();
}

type MatchableOrder = Pick<
  Order,
  "shipping_recipient_source" | "beneficiary_last_name" | "purchaser_name" | "shipping_recipient_name" | "primary_street_address" | "city" | "state" | "zip"
>;

/**
 * Finds the one candidate order matching an EasyPost shipment's recipient,
 * for auto-linking a label created outside this app (e.g. purchased
 * directly from EasyPost's own web panel, which never registers a tracker
 * through our own "create shipment" flow and so never gets webhook events
 * matched by provider_tracker_id). Uses the same two-factor match already
 * proven for Combined/Individual report grouping — last name + normalized
 * delivery address, since address alone risks combining unrelated people
 * who share an address (see shipmentGrouping.ts). Returns null on zero OR
 * multiple matches: given the real cost of attaching a stranger's tracking
 * to the wrong order in this domain, an ambiguous match is never guessed
 * at, only an exact, unique one is acted on.
 */
export function matchOrderForRecipient<T extends MatchableOrder>(candidates: T[], recipient: EasyPostAddress): T | null {
  if (!recipient.name || !recipient.street1 || !recipient.city || !recipient.state || !recipient.zip) return null;

  const recipientLastName = lastNameFromLabelName(recipient.name);
  const recipientAddressKey = normalizeAddress({
    primary_street_address: recipient.street1,
    city: recipient.city,
    state: recipient.state,
    zip: recipient.zip,
  });

  const matches = candidates.filter(
    (order) => extractLastName(order) === recipientLastName && normalizeAddress(order) === recipientAddressKey,
  );

  return matches.length === 1 ? matches[0]! : null;
}
