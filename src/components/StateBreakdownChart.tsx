import { isPrimaryState } from "../lib/primaryStates";

// `received` from the backend (worker/routes/dashboard.ts's Area 3) is the
// state's real grand total, incremented for every order regardless of
// status — NOT a separate exclusive bucket alongside pending/shipped. Only
// orders whose status is in PENDING_STATUSES or SHIPPED_STATUSES land in
// those two sub-counts; everything else (HISTORICAL_UNRECONCILED, CANCELED)
// is counted in `received` only. So the bar's true total is `received`
// itself, and "Other" below is the remainder after pending+shipped are
// subtracted — not a fourth independent series.
const SERIES: { key: "pending" | "shipped" | "other"; label: string; color: string }[] = [
  { key: "pending", label: "Pending", color: "var(--color-fill-warning)" },
  { key: "shipped", label: "Shipped", color: "var(--color-fill-success)" },
  { key: "other", label: "Other", color: "var(--color-fill-muted)" },
];

const OTHERS_LABEL = "Others";
// Below this share of the row's own bar width, a segment is too narrow to
// legibly fit its inline number (it was overflowing into the total column
// next to it, e.g. a 74-count "Other" sliver on California's ~3,900-wide
// bar) — hide the label and rely on the hover tooltip instead.
const MIN_LABEL_PCT = 4;

interface StateCounts {
  received: number;
  pending: number;
  shipped: number;
}

function groupOthers(stateEntries: [string, StateCounts][]): [string, StateCounts][] {
  const primary = stateEntries.filter(([state]) => isPrimaryState(state));
  const rest = stateEntries.filter(([state]) => !isPrimaryState(state));
  primary.sort(([, a], [, b]) => b.received - a.received);
  if (rest.length === 0) return primary;
  const others = rest.reduce(
    (acc, [, c]) => ({ received: acc.received + c.received, pending: acc.pending + c.pending, shipped: acc.shipped + c.shipped }),
    { received: 0, pending: 0, shipped: 0 },
  );
  return [...primary, [OTHERS_LABEL, others]];
}

/** Per-state horizontal stacked bars (Pending/Shipped/Other, out of each state's real total), each bar's length scaled relative to the state with the largest total. Non-primary states are combined into one "Others" row. Shared by the staff Home page and its Smart Access mirror. */
export default function StateBreakdownChart({ stateEntries: rawStateEntries }: { stateEntries: [string, StateCounts][] }) {
  if (rawStateEntries.length === 0) {
    return <div className="micro-copy">No orders yet.</div>;
  }

  const stateEntries = groupOthers(rawStateEntries);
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
              <span style={{ width: "3.5rem", fontSize: "0.8rem", fontWeight: 600, flexShrink: 0 }}>{state}</span>
              <div style={{ flex: 1, display: "flex", height: "1.4rem" }}>
                {total === 0
                  ? null
                  : (() => {
                      const visible = SERIES.filter((s) => segments[s.key] > 0);
                      return visible.map((s, i) => {
                        const value = segments[s.key];
                        const effectivePct = (value / total) * barWidthPct;
                        return (
                          <div
                            key={s.key}
                            title={`${s.label}: ${value}`}
                            style={{
                              width: `${effectivePct}%`,
                              background: s.color,
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              overflow: "hidden",
                              color: "white",
                              fontSize: "0.7rem",
                              fontWeight: 600,
                              whiteSpace: "nowrap",
                              borderTopLeftRadius: i === 0 ? "var(--radius-md)" : 0,
                              borderBottomLeftRadius: i === 0 ? "var(--radius-md)" : 0,
                              borderTopRightRadius: i === visible.length - 1 ? "var(--radius-md)" : 0,
                              borderBottomRightRadius: i === visible.length - 1 ? "var(--radius-md)" : 0,
                            }}
                          >
                            {effectivePct >= MIN_LABEL_PCT ? value : ""}
                          </div>
                        );
                      });
                    })()}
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
