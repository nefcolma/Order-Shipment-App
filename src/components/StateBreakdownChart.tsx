const SERIES: { key: "received" | "pending" | "shipped"; label: string; color: string }[] = [
  { key: "received", label: "Received", color: "var(--color-accent)" },
  { key: "pending", label: "Pending", color: "var(--color-warning)" },
  { key: "shipped", label: "Shipped", color: "var(--color-success)" },
];

interface StateCounts {
  received: number;
  pending: number;
  shipped: number;
}

/** Per-state horizontal stacked bars (Received/Pending/Shipped), each bar's length scaled relative to the state with the largest total. Shared by the staff Home page and its Smart Access mirror. */
export default function StateBreakdownChart({ stateEntries }: { stateEntries: [string, StateCounts][] }) {
  if (stateEntries.length === 0) {
    return <div className="micro-copy">No orders yet.</div>;
  }

  const totals = stateEntries.map(([, c]) => c.received + c.pending + c.shipped);
  const maxTotal = Math.max(...totals, 1);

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
          const total = counts.received + counts.pending + counts.shipped;
          const barWidthPct = (total / maxTotal) * 100;
          return (
            <div key={state} className="row" style={{ gap: "0.5rem", alignItems: "center", flexWrap: "nowrap" }}>
              <span style={{ width: "2rem", fontSize: "0.8rem", fontWeight: 600, flexShrink: 0 }}>{state}</span>
              <div style={{ flex: 1, display: "flex", height: "1.4rem" }}>
                {total === 0
                  ? null
                  : SERIES.map((s, i) => {
                      const value = counts[s.key];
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
              <span style={{ width: "2rem", textAlign: "right", fontSize: "0.8rem", color: "var(--color-text-muted)", flexShrink: 0 }}>
                {total}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
