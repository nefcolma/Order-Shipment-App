import type { ComponentType, ReactNode, SVGProps } from "react";

const BOX_TONE: Record<"accent" | "warning" | "success", { bg: string; fg: string }> = {
  accent: { bg: "var(--color-accent-soft)", fg: "var(--color-accent-text)" },
  warning: { bg: "var(--tone-warning-bg)", fg: "var(--color-warning)" },
  success: { bg: "var(--tone-success-bg)", fg: "var(--color-success)" },
};

/** KPI-tile title with a colored icon box, matching the reference dashboard's card headers. Shared by the staff Home page and its Smart Access mirror. */
export function KpiCardTitle({
  icon: Icon,
  tone,
  children,
}: {
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  tone: "accent" | "warning" | "success";
  children: ReactNode;
}) {
  const { bg, fg } = BOX_TONE[tone];
  return (
    <div className="row" style={{ gap: "0.6rem", alignItems: "center", flexWrap: "nowrap" }}>
      <span
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          width: "2.25rem",
          height: "2.25rem",
          borderRadius: "var(--radius-md)",
          background: bg,
          color: fg,
          flexShrink: 0,
        }}
      >
        <Icon />
      </span>
      <div className="ui-label">{children}</div>
    </div>
  );
}

/** Lighter title treatment for chart/list sections (no colored box) — matching the reference's smaller inline icons next to "Shipment status breakdown" / "Orders by state". */
export function SectionCardTitle({ icon: Icon, children }: { icon: ComponentType<SVGProps<SVGSVGElement>>; children: ReactNode }) {
  return (
    <div className="row" style={{ gap: "0.4rem", alignItems: "center", flexWrap: "nowrap" }}>
      <Icon style={{ color: "var(--color-text-muted)" }} />
      <div className="ui-label">{children}</div>
    </div>
  );
}
