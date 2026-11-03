import { dateKeyInZone } from "./centralTime";

/**
 * How many calendar days (Central time) before its Expected Ship Date an order
 * is being shipped today — 0 when it is due today, overdue, or has no date.
 *
 * Logistics may ship the next day's orders early when the day is light
 * (Shipments → For Shipping → "Add Tomorrow's Orders"); this is what the audit
 * trail records so an early shipment is never invisible.
 */
export function daysShippedEarly(eligibleShipAtIso: string | null | undefined, todayDateKey: string): number {
  if (!eligibleShipAtIso) return 0;
  const eligible = new Date(eligibleShipAtIso);
  if (Number.isNaN(eligible.getTime())) return 0;
  const eligibleKey = dateKeyInZone(eligible);
  const diff = Math.round((Date.parse(`${eligibleKey}T00:00:00Z`) - Date.parse(`${todayDateKey}T00:00:00Z`)) / 86_400_000);
  return diff > 0 ? diff : 0;
}
