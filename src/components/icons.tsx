// Minimal inline SVG icons for the sidebar nav — kept dependency-free
// (no icon library installed in this project) per the functional-first UI
// approach. Every icon uses currentColor and a shared 20x20 viewBox so
// they inherit the surrounding link's color/size consistently.
import type { SVGProps } from "react";

function Svg(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      width="1.1rem"
      height="1.1rem"
      style={{ flexShrink: 0 }}
      {...props}
    />
  );
}

export function HomeIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M3.5 9.5 10 4l6.5 5.5" />
      <path d="M5.5 8.5V16h9V8.5" />
    </Svg>
  );
}

export function ReportHistoryIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M6 3h5.5L15 6.5V17H6z" />
      <path d="M11.5 3v3.5H15" />
      <path d="M8 10.5h4M8 13.5h4" />
    </Svg>
  );
}

export function SmartChargesIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <circle cx="10" cy="10" r="6.75" />
      <path d="M10 6.25v7.5" />
      <path d="M12.3 8.1c0-1-1-1.6-2.3-1.6s-2.3.6-2.3 1.5.7 1.2 2.3 1.5c1.6.3 2.3.6 2.3 1.6S11.3 12.6 10 12.6c-1.1 0-2-.5-2.3-1.3" />
    </Svg>
  );
}

export function UploadIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M4 13v2.5A1.5 1.5 0 0 0 5.5 17h9a1.5 1.5 0 0 0 1.5-1.5V13" />
      <path d="M10 12.5V3.5" />
      <path d="M6.5 7 10 3.5 13.5 7" />
    </Svg>
  );
}

export function AnomaliesIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M10 3.5 17 16H3z" />
      <path d="M10 8.5v3.25" />
      <path d="M10 14.1v.05" />
    </Svg>
  );
}

export function HoldRulesIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M10 3 16 5.5v4c0 3.6-2.4 6-6 7.5-3.6-1.5-6-3.9-6-7.5v-4z" />
      <path d="M7.75 10 9.25 11.5 12.5 8.25" />
    </Svg>
  );
}

export function UsersIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <circle cx="7.5" cy="7" r="2.25" />
      <path d="M3 16v-.75C3 12.9 4.9 11 7.25 11h.5c2.35 0 4.25 1.9 4.25 4.25V16" />
      <circle cx="13.75" cy="7.5" r="1.85" />
      <path d="M13 11.15c1.95.25 3.5 1.9 3.5 3.9V16" />
    </Svg>
  );
}

export function AuditLogIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M7 3.5h6a1 1 0 0 1 1 1V16a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1z" />
      <path d="M8.25 3v-.25a1.5 1.5 0 0 1 1.5-1.5h.5a1.5 1.5 0 0 1 1.5 1.5V3" />
      <path d="M8 8h4M8 10.75h4M8 13.5h2.5" />
    </Svg>
  );
}

export function SettingsIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <circle cx="10" cy="10" r="2.5" />
      <path d="M10 3v1.6M10 15.4V17M17 10h-1.6M4.6 10H3M14.7 5.3l-1.1 1.1M6.4 13.6l-1.1 1.1M14.7 14.7l-1.1-1.1M6.4 6.4 5.3 5.3" />
    </Svg>
  );
}

export function LogoutIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M8.5 17H4.5A1.5 1.5 0 0 1 3 15.5v-11A1.5 1.5 0 0 1 4.5 3h4" />
      <path d="M12.5 13.5 17 10l-4.5-3.5" />
      <path d="M17 10H8" />
    </Svg>
  );
}

// Read-only realm marker used in place of a personal avatar (Smart Access
// has no individual identity to abbreviate).
export function ViewOnlyIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M2.5 10S5.5 4.5 10 4.5 17.5 10 17.5 10 14.5 15.5 10 15.5 2.5 10 2.5 10z" />
      <circle cx="10" cy="10" r="2.25" />
    </Svg>
  );
}

// Dashboard KPI-tile icons, added for the "Shipment status breakdown" /
// "By state" reference layout — same shared line-art style as the nav icons.
export function PackageIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M10 3.5 16.5 7 10 10.5 3.5 7z" />
      <path d="M3.5 7v6.5L10 17l6.5-3.5V7" />
      <path d="M10 10.5V17" />
    </Svg>
  );
}

export function TruckIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M2.5 6h8v7.5h-8z" />
      <path d="M10.5 9h3.5l2.5 2.5v2h-6z" />
      <circle cx="6" cy="14.5" r="1.4" />
      <circle cx="13.5" cy="14.5" r="1.4" />
    </Svg>
  );
}

export function CalendarIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <rect x="3" y="4.5" width="14" height="12" rx="1.2" />
      <path d="M3 8h14" />
      <path d="M6.5 3v3M13.5 3v3" />
    </Svg>
  );
}

export function PieChartIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M10 3.5a6.5 6.5 0 1 0 6.5 6.5H10z" />
      <path d="M13 3.9A6.5 6.5 0 0 1 16.1 7H10z" />
    </Svg>
  );
}

export function LocationPinIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M10 17s5.5-5.1 5.5-9A5.5 5.5 0 0 0 4.5 8c0 3.9 5.5 9 5.5 9z" />
      <circle cx="10" cy="8" r="2" />
    </Svg>
  );
}

export function TrashIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M4.5 6h11" />
      <path d="M8 6V4.5h4V6" />
      <path d="M5.5 6 6.2 16A1 1 0 0 0 7.2 17h5.6a1 1 0 0 0 1-0.9L14.5 6" />
      <path d="M8.5 9v5M11.5 9v5" />
    </Svg>
  );
}

export function RestoreIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M4.5 8A5.75 5.75 0 1 1 5 12.5" />
      <path d="M4.5 4v4h4" />
    </Svg>
  );
}

export function CancelIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <circle cx="10" cy="10" r="6.5" />
      <path d="M7.2 7.2l5.6 5.6" />
    </Svg>
  );
}

// Disclosure indicator for the sidebar's expandable nav groups (see
// SidebarNavGroup.tsx) — small on purpose, meant to sit at the end of a
// nav row rather than stand alone.
export function MonthlyNumbersIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M3 17h14" />
      <path d="M5 14v-3.5M9 14V8M13 14V5.5M16.5 14V3" />
    </Svg>
  );
}

export function InvoiceIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M6 2.5h6l2.5 2.5V17a.5.5 0 0 1-.5.5H6a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5z" />
      <path d="M12 2.5V5a.5.5 0 0 0 .5.5H15" />
      <path d="M10 8v5M8.25 9.25a1.5 1.5 0 0 1 1.5-1.25h.5a1.5 1.5 0 0 1 0 3h-1a1.5 1.5 0 0 0 0 3h.5a1.5 1.5 0 0 0 1.5-1.25" />
    </Svg>
  );
}

export function ChevronDownIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg width="0.85rem" height="0.85rem" {...props}>
      <path d="M5 7.5 10 12.5 15 7.5" />
    </Svg>
  );
}

// "View full text" trigger for a cell whose content is clipped by its own
// fixed width (e.g. Remarks) — a small expand/diagonal-arrows glyph.
export function ExpandIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg width="0.85rem" height="0.85rem" {...props}>
      <path d="M7.5 3H3v4.5M12.5 17H17v-4.5M3 3l5.5 5.5M17 17l-5.5-5.5" />
    </Svg>
  );
}

// Show / hide password toggle (PasswordInput).
export function EyeIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M1.5 10S4.5 4.5 10 4.5 18.5 10 18.5 10 15.5 15.5 10 15.5 1.5 10 1.5 10Z" />
      <circle cx="10" cy="10" r="2.5" />
    </Svg>
  );
}

export function EyeOffIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M3 3l14 14" />
      <path d="M8.2 4.8A8.6 8.6 0 0 1 10 4.5C15.5 4.5 18.5 10 18.5 10a15 15 0 0 1-2.6 3.2" />
      <path d="M5.6 6.2A15.2 15.2 0 0 0 1.5 10S4.5 15.5 10 15.5a8.4 8.4 0 0 0 3.3-.7" />
      <path d="M8.4 8.4a2.5 2.5 0 0 0 3.2 3.2" />
    </Svg>
  );
}


// Edit (pencil) — the "edit address" button in the Shipments tables.
export function PencilIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg width="0.85rem" height="0.85rem" {...props}>
      <path d="M12.8 3.7a1.6 1.6 0 0 1 2.3 0l1.2 1.2a1.6 1.6 0 0 1 0 2.3L7.5 16H4v-3.5z" />
      <path d="M11.2 5.3l3.5 3.5" />
    </Svg>
  );
}

// Light / dark / follow-the-system (ThemeToggle).
export function SunIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <circle cx="10" cy="10" r="3.2" />
      <path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4" />
    </Svg>
  );
}

export function MoonIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <path d="M16.5 11.8A6.6 6.6 0 0 1 8.2 3.5a6.6 6.6 0 1 0 8.3 8.3z" />
    </Svg>
  );
}

export function MonitorIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Svg {...props}>
      <rect x="2.5" y="3.5" width="15" height="10" rx="1.5" />
      <path d="M7 17h6M10 13.5V17" />
    </Svg>
  );
}
