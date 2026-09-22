// Matches the real reference Masterlist's own red-on-negative convention
// for "Days before shipping" (a negative value means overdue) — shared by
// every table that renders this column (For Shipping / Removed-Cancelled,
// both realms) so the threshold/color can't drift between them.
export default function DaysBeforeShipping({ value }: { value: number }) {
  if (value >= 0) return <>{value}</>;
  return <span style={{ color: "var(--color-danger)", fontWeight: 600 }}>{value}</span>;
}
