const STATUS_CLASS: Record<string, string> = {
  ON_HOLD: "badge-hold",
  READY_TO_SHIP: "badge-ready",
  BATCHED: "badge-batched",
  LABEL_CREATED: "badge-batched",
  PRE_TRANSIT: "badge-pretransit",
  IN_TRANSIT: "badge-transit",
  OUT_FOR_DELIVERY: "badge-outfordelivery",
  UNKNOWN: "badge-neutral",
  DELIVERED: "badge-ready",
  HISTORICAL_UNRECONCILED: "badge-neutral",
  DELIVERY_EXCEPTION: "badge-exception",
  ADDRESS_CHANGE_REQUIRED: "badge-exception",
  RETURN_TO_SENDER: "badge-exception",
  CANCELED: "badge-neutral",
  IMPORTED: "badge-ready",
  IMPORTED_WITH_WARNINGS: "badge-hold",
  REJECTED: "badge-exception",
  FAILED: "badge-exception",
  UPLOADED: "badge-neutral",
  VALIDATING: "badge-neutral",
  COMPLETE: "badge-ready",
  VOIDED: "badge-neutral",
  GENERATING: "badge-hold",
};

// Wording matches the Status filter ("Returned to Sender"); everything else is
// just the enum with spaces.
const LABELS: Record<string, string> = { RETURN_TO_SENDER: "RETURNED_TO_SENDER" };

export default function StatusBadge({ status }: { status: string }) {
  const cls = STATUS_CLASS[status] ?? "badge-neutral";
  return <span className={`badge ${cls}`}>{(LABELS[status] ?? status).replaceAll("_", " ")}</span>;
}
