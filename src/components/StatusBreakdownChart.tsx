// Mostly StatusBadge.tsx's own status→color mapping (kept separate since
// badges use a soft background + colored text/border, while a stacked bar
// segment needs a solid fill) — this app's own accent/warning/success
// palette rather than the unrelated purple/orange/teal from any reference
// screenshot, so this reads as part of the same product. BATCHED gets its
// own muted teal rather than reusing LABEL_CREATED's accent color — the two
// commonly appear side by side in this exact breakdown and need to be
// visually distinguishable, not just distinguishable by position.
const BATCHED_COLOR = "var(--color-fill-teal)";
const STATUS_COLOR: Record<string, string> = {
  ON_HOLD: "var(--color-fill-warning)",
  READY_TO_SHIP: "var(--color-fill-success)",
  DELIVERED: "var(--color-fill-success)",
  BATCHED: BATCHED_COLOR,
  LABEL_CREATED: "var(--color-accent)",
  IN_TRANSIT: "var(--color-accent)",
};
const DEFAULT_COLOR = "var(--color-fill-muted)";

/** Horizontal stacked-bar breakdown of a status→count map, with a legend below. Shared by the staff Home page and its Smart Access mirror. */
export default function StatusBreakdownChart({ byStatus }: { byStatus: Record<string, number> }) {
  const entries = Object.entries(byStatus).filter(([, count]) => count > 0);
  const total = entries.reduce((sum, [, count]) => sum + count, 0);

  if (total === 0) {
    return <div className="micro-copy">Nothing waiting to ship right now.</div>;
  }

  const sorted = [...entries].sort(([, a], [, b]) => b - a);

  return (
    <div className="stack" style={{ gap: "0.6rem" }}>
      <div style={{ display: "flex", height: "1.75rem" }}>
        {sorted.map(([status, count], i) => {
          const pct = Math.round((count / total) * 100);
          return (
            <div
              key={status}
              title={`${status.replaceAll("_", " ")}: ${count} (${pct}%)`}
              style={{
                width: `${(count / total) * 100}%`,
                background: STATUS_COLOR[status] ?? DEFAULT_COLOR,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "white",
                fontSize: pct >= 12 ? "0.75rem" : "0.65rem",
                fontWeight: 600,
                whiteSpace: "nowrap",
                borderTopLeftRadius: i === 0 ? "var(--radius-md)" : 0,
                borderBottomLeftRadius: i === 0 ? "var(--radius-md)" : 0,
                borderTopRightRadius: i === sorted.length - 1 ? "var(--radius-md)" : 0,
                borderBottomRightRadius: i === sorted.length - 1 ? "var(--radius-md)" : 0,
              }}
            >
              {pct}%
            </div>
          );
        })}
      </div>
      <table className="data-table" style={{ border: "none" }}>
        <tbody>
          {sorted.map(([status, count]) => (
            <tr key={status}>
              <td style={{ width: "1.25rem" }}>
                <span
                  style={{
                    display: "inline-block",
                    width: "0.7rem",
                    height: "0.7rem",
                    borderRadius: "999px",
                    background: STATUS_COLOR[status] ?? DEFAULT_COLOR,
                  }}
                />
              </td>
              <td>{status.replaceAll("_", " ")}</td>
              <td style={{ textAlign: "right" }}>{count}</td>
              <td style={{ textAlign: "right", color: "var(--color-text-muted)" }}>{Math.round((count / total) * 100)}%</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
