import type { CetRow } from "./cetParser";
import type { ImportIssueCode } from "../db/types";

export interface ValidationIssue {
  fieldName: string | null;
  issueCode: Extract<ImportIssueCode, "MISSING_REQUIRED_FIELD" | "INVALID_DATE" | "INVALID_STATE" | "INVALID_ZIP">;
  message: string;
  incomingValue: string | null;
}

export interface ValidatedOrderInput {
  contractNumber: string;
  saleDate: string | null;
  saleEntryDate: string;
  purchaserName: string;
  primaryStreetAddress: string;
  secondaryAddress: string;
  city: string;
  stateRaw: string;
  state: string;
  zip: string;
  primaryPhoneRaw: string;
  primaryPhoneNormalized: string;
  emailRaw: string;
  emailNormalized: string;
  beneficiaryName: string;
  beneficiaryLastName: string;
  beneficiaryFirstName: string;
  beneficiaryMiddleName: string;
  beneficiaryPrefix: string;
  salesTypeCd: string;
  salesStatusCd: string;
  salesNeedTypeCd: string;
  specialComments: string;
  shippingRecipientName: string;
  shippingRecipientSource: "PURCHASER" | "BENEFICIARY";
  /**
   * false when `state` has no active hold_rules row — no longer a
   * blocking issue (2026-08-28: explicit request to import these rows
   * anyway, rather than rejecting the whole file), but the caller
   * (worker/routes/imports.ts) still needs to know, so it can park the
   * order on `pending_hold_rule_state` instead of computing a real hold
   * period it doesn't actually have yet.
   */
  hasActiveHoldRule: boolean;
}

const ZIP_RE = /^\d{5}(-?\d{4})?$/;
const STATE_RE = /^[A-Z]{2}$/;

/**
 * shipping_recipient_name / _source: originally defaulted to Purchaser,
 * falling back to Beneficiary only when Purchaser was blank (the spec left
 * this open — see docs/spec §14 item 3). Reversed 2026-09-17 per explicit
 * business correction, confirmed against real production data first: of
 * the 1,048 real CET-imported orders, 100% had Beneficiary data available,
 * so the old rule meant Beneficiary was effectively never used, and 40 of
 * those had a Beneficiary whose last name didn't even match the Purchaser's
 * — a real, visible shipping-recipient error (e.g. Purchaser "Gruwell,
 * Lesli" / Beneficiary "Wheeler, Kay Ellen", confirmed against the real
 * Masterlist file, which itself tracks orders by the Beneficiary/decedent's
 * name). "Purchaser" is frequently a funeral-home staff member entering
 * orders for many different families/branches under one name (see the
 * "62 pedidos" Combined/Individual note in CLAUDE.md) — not the actual
 * shipping recipient. Beneficiary is now the default; Purchaser is only
 * used when a row has no usable Beneficiary name at all. Still recorded
 * per-order via shipping_recipient_source so it can be revisited/corrected
 * in bulk later without re-parsing anything.
 */
export function validateCetRow(
  row: CetRow,
  activeHoldRuleStates: ReadonlySet<string>,
): { ok: true; value: ValidatedOrderInput } | { ok: false; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = [];

  if (!row.contractNumber) {
    issues.push({
      fieldName: "Contract No.",
      issueCode: "MISSING_REQUIRED_FIELD",
      message: "Contract Number is required.",
      incomingValue: null,
    });
  }

  if (!row.saleEntryRaw) {
    issues.push({
      fieldName: "Sale Entry",
      issueCode: "MISSING_REQUIRED_FIELD",
      message: "Sale Entry date is required.",
      incomingValue: null,
    });
  } else if (!row.saleEntryDate) {
    issues.push({
      fieldName: "Sale Entry",
      issueCode: "INVALID_DATE",
      message: `Could not parse Sale Entry date "${row.saleEntryRaw}".`,
      incomingValue: row.saleEntryRaw,
    });
  }

  if (row.saleDateRaw && !row.saleDate) {
    issues.push({
      fieldName: "Sale Date",
      issueCode: "INVALID_DATE",
      message: `Could not parse Sale Date "${row.saleDateRaw}".`,
      incomingValue: row.saleDateRaw,
    });
  }

  if (!row.state) {
    issues.push({
      fieldName: "State",
      issueCode: "MISSING_REQUIRED_FIELD",
      message: "State is required.",
      incomingValue: null,
    });
  } else if (!STATE_RE.test(row.state)) {
    issues.push({
      fieldName: "State",
      issueCode: "INVALID_STATE",
      message: `"${row.stateRaw}" is not a valid 2-letter state code.`,
      incomingValue: row.stateRaw,
    });
  }
  // A missing hold rule for an otherwise-valid state is deliberately NOT
  // pushed to `issues` (would block the whole file) — see hasActiveHoldRule
  // below instead.

  if (!row.primaryStreetAddress) {
    issues.push({
      fieldName: "Primary Street Address",
      issueCode: "MISSING_REQUIRED_FIELD",
      message: "A usable shipping street address is required.",
      incomingValue: null,
    });
  }

  if (!row.zip) {
    issues.push({
      fieldName: "Zip",
      issueCode: "MISSING_REQUIRED_FIELD",
      message: "Zip is required.",
      incomingValue: null,
    });
  } else if (!ZIP_RE.test(row.zip)) {
    issues.push({
      fieldName: "Zip",
      issueCode: "INVALID_ZIP",
      message: `"${row.zip}" is not a valid ZIP or ZIP+4.`,
      incomingValue: row.zip,
    });
  }

  let shippingRecipientName = "";
  let shippingRecipientSource: "PURCHASER" | "BENEFICIARY" = "BENEFICIARY";
  if (row.beneficiaryName || row.beneficiaryFirstName || row.beneficiaryLastName) {
    shippingRecipientName = row.beneficiaryName || [row.beneficiaryFirstName, row.beneficiaryLastName].filter(Boolean).join(" ");
    shippingRecipientSource = "BENEFICIARY";
  } else if (row.purchaserName) {
    shippingRecipientName = row.purchaserName;
    shippingRecipientSource = "PURCHASER";
  } else {
    issues.push({
      fieldName: "Purchaser Name / Beneficiary Name",
      issueCode: "MISSING_REQUIRED_FIELD",
      message: "At least one usable name (purchaser or beneficiary) is required.",
      incomingValue: null,
    });
  }

  if (issues.length > 0) return { ok: false, issues };

  return {
    ok: true,
    value: {
      contractNumber: row.contractNumber,
      saleDate: row.saleDate,
      saleEntryDate: row.saleEntryDate as string,
      purchaserName: row.purchaserName,
      primaryStreetAddress: row.primaryStreetAddress,
      secondaryAddress: row.secondaryAddress,
      city: row.city,
      stateRaw: row.stateRaw,
      state: row.state,
      zip: row.zip,
      primaryPhoneRaw: row.primaryPhoneRaw,
      primaryPhoneNormalized: row.primaryPhoneNormalized,
      emailRaw: row.emailRaw,
      emailNormalized: row.emailNormalized,
      beneficiaryName: row.beneficiaryName,
      beneficiaryLastName: row.beneficiaryLastName,
      beneficiaryFirstName: row.beneficiaryFirstName,
      beneficiaryMiddleName: row.beneficiaryMiddleName,
      beneficiaryPrefix: row.beneficiaryPrefix,
      salesTypeCd: row.salesTypeCd,
      salesStatusCd: row.salesStatusCd,
      salesNeedTypeCd: row.salesNeedTypeCd,
      specialComments: row.specialComments,
      shippingRecipientName,
      shippingRecipientSource,
      hasActiveHoldRule: activeHoldRuleStates.has(row.state),
    },
  };
}
