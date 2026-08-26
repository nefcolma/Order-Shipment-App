// `received` from the backend (worker/routes/dashboard.ts's Area 3) is the
// state's real grand total, incremented for every order regardless of
// status — NOT a separate exclusive bucket alongside pending/shipped. Only
// orders whose status is in PENDING_STATUSES or SHIPPED_STATUSES land in
// those two sub-counts; everything else (HISTORICAL_UNRECONCILED, CANCELED)
// is counted in `received` only. So the bar's true total is `received`
// itself, and "Other" below is the remainder after pending+shipped are
// subtracted — not a fourth independent series.
const SERIES: { key: "pending" | "shipped" | "other"; label: string; color: string }[] = [
  { key: "pending", label: "Pending", color: "var(--color-warning)" },
  { key: "shipped", label: "Shipped", color: "var(--color-success)" },
  { key: "other", label: "Other", color: "var(--color-text-muted)" },
];

interface StateCounts {
  received: number;
  pending: number;
  shipped: number;
}

/** Per-state horizontal stacked bars (Pending/Shipped/Other, out of each state's real total), each bar's length scaled relative to the state with the largest total. Shared by the staff Home page and its Smart Access mirror. */
export default function StateBreakdownChart({ stateEntries }: { stateEntries: [string, StateCounts][] }) {
  if (stateEntries.length === 0) {
    return <div className="micro-copy">No orders yet.</div>;
  }

  const maxTotal = Math.max(...stateEntries.map(([, c]) => c.received), 1);

  return (
    <div className="stack" style={{ gap: "0.6rem" }}>
      <div className="row" style={{ gap: "0.85rem" }}>
        {SERIES.map((s) => (
          <span key={s.key} className="micro-copy" style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem" }}>
            <span style={{ display: "inline-block", width: "0.6rem", height: "0.6rem", borderRadius: "999px", background: s.color }} />
            {s.label}
          </span>
        ))}
      </div>
      <div className="stack" style={{ gap: "0.4rem" }}>
        {stateEntries.map(([state, counts]) => {
          const total = counts.received;
          const barWidthPct = (total / maxTotal) * 100;
          const segments = {
            pending: counts.pending,
            shipped: counts.shipped,
            other: Math.max(total - counts.pending - counts.shipped, 0),
          };
          return (
            <div key={state} className="row" style={{ gap: "0.5rem", alignItems: "center", flexWrap: "nowrap" }}>
              <span style={{ width: "2rem", fontSize: "0.8rem", fontWeight: 600, flexShrink: 0 }}>{state}</span>
              <div style={{ flex: 1, display: "flex", height: "1.4rem" }}>
                {total === 0
                  ? null
                  : SERIES.map((s, i) => {
                      const value = segments[s.key];
                      if (value === 0) return null;
                      return (
                        <div
                          key={s.key}
                          title={`${s.label}: ${value}`}
                          style={{
                            width: `${(value / total) * barWidthPct}%`,
                            background: s.color,
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            color: "white",
                            fontSize: "0.7rem",
                            fontWeight: 600,
                            whiteSpace: "nowrap",
                            borderTopLeftRadius: i === 0 ? "var(--radius-md)" : 0,
                            borderBottomLeftRadius: i === 0 ? "var(--radius-md)" : 0,
                          }}
                        >
                          {value}
                        </div>
                      );
                    })}
              </div>
              <span style={{ width: "2.5rem", textAlign: "right", fontSize: "0.8rem", color: "var(--color-text-muted)", flexShrink: 0 }}>
                {total}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
