/**
 * Applies a staff-approved allow-list on top of the real, freshly-computed
 * eligible-orders set for `POST /shipping-batches` (see the "Preview &
 * approve orders before generating shipping reports" feature). Deliberately
 * an allow-list, not an exclude-list: `approvedIds` is the exact set the
 * user saw and checked in the preview modal. An id present in `eligible`
 * but NOT in `approvedIds` is left out just as if it were ineligible — this
 * covers both "the user deliberately deselected it" and "it became
 * eligible after the preview was fetched and was never actually shown to
 * them," which must never be swept in silently either way. An id present
 * in `approvedIds` but no longer in `eligible` (raced out — claimed by a
 * concurrent batch, put back on hold, deleted, etc. since the preview was
 * fetched) is silently dropped rather than force-included, and counted in
 * `skippedNoLongerEligibleCount` so the caller can be transparent about it.
 *
 * `approvedIds: null` means "no approval step happened" (the legacy/
 * unfiltered call shape) — every truly eligible order passes through
 * unchanged, byte-for-byte matching this endpoint's original behavior.
 */
export function applyApprovedOrderSelection<T extends { id: string }>(
  eligible: T[],
  approvedIds: Set<string> | null,
): { finalOrders: T[]; skippedNoLongerEligibleCount: number } {
  if (!approvedIds) return { finalOrders: eligible, skippedNoLongerEligibleCount: 0 };
  const finalOrders = eligible.filter((o) => approvedIds.has(o.id));
  return { finalOrders, skippedNoLongerEligibleCount: approvedIds.size - finalOrders.length };
}
