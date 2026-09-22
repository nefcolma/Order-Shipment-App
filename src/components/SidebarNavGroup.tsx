import { useEffect, useState, type SVGProps } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import { ChevronDownIcon } from "./icons";

export interface SidebarNavChild {
  /** The value this child represents in the group's own `?tab=` param — used to tell which child is active, since same-pathname/different-query links don't get that for free from NavLink. Ignored for a child whose `to` points at a genuinely different pathname (e.g. Invoices, moved under Shipments 2026-09-07) — that kind is matched by pathname alone instead, same as a plain top-level link, but still needs a unique value here for the React key. */
  tabKey: string;
  to: string;
  label: string;
}

export interface SidebarNavItemDef {
  to: string;
  label: string;
  icon: (props: SVGProps<SVGSVGElement>) => JSX.Element;
  /** Present only for the items that should render as a collapsible dropdown (currently just "Shipments") — every other item stays a plain link. */
  children?: SidebarNavChild[];
}

/** Strips a `?tab=...` (or any query string) off a child/group `to`, so two children can be compared by pathname alone regardless of which one happens to carry a query string. */
function pathnameOf(to: string): string {
  return to.split("?")[0]!;
}

/**
 * Renders one sidebar nav entry — a plain link, or (when `item.children` is
 * set) a collapsible dropdown group. The label (icon + text) is a plain
 * link that navigates to `item.to` (which each Shipments page already
 * defaults to its "For Shipping" tab when no `?tab=` is present); the
 * chevron is a separate button that only ever toggles open/closed,
 * independent of navigation (2026-08-28: "permite abrir y cerrar el
 * dropdown" — the first version could only ever open, never close). Kept
 * as two sibling controls rather than nesting the button inside the link,
 * since a <button> inside an <a> isn't valid markup.
 *
 * Open/closed state is resynced from scratch on every real navigation
 * (the effect below keys off `location.pathname`, not `isOnGroup` itself)
 * so arriving at Shipments from anywhere else auto-opens it, and leaving
 * it for a different section auto-closes it ("al cambiar de sección se
 * cierre en automático") — while switching between For Shipping/Shipped/
 * Removed-Cancelled, which only changes the `?tab=` query string, not the
 * pathname, correctly leaves the open/closed state alone. Because that
 * effect is keyed off pathname rather than running continuously, a
 * manual chevron-toggle while sitting on a *different* page (previewing
 * the sub-items without navigating there) isn't immediately fought by
 * this same effect — it only resyncs on the next real navigation.
 * Shared between the staff Layout and the Smart Access mirror so this
 * behavior can't drift between the two.
 *
 * 2026-09-07: generalized to also support a child that's a genuinely
 * separate route (Invoices, moved under Shipments here) alongside the
 * original same-pathname/different-`?tab=` children (For Shipping/Shipped/
 * Removed-Cancelled) — a child is matched by its own pathname when that
 * differs from the group's `item.to`, or by `?tab=` when it shares it, so
 * both kinds can live in the same dropdown without one style's matching
 * logic accidentally applying to the other. `isOnGroup` (which drives
 * auto-expand-on-arrival and the parent row's own highlight) is true on
 * the group's own pathname *or* any distinct-route child's pathname, so
 * landing on Invoices opens the dropdown and highlights it exactly like
 * landing on any of the tab children already does.
 */
export default function SidebarNavItem({ item, collapsed }: { item: SidebarNavItemDef; collapsed: boolean }) {
  const location = useLocation();
  const groupPathname = pathnameOf(item.to);
  const childPathnames = (item.children ?? []).map((c) => pathnameOf(c.to));
  const isOnGroup = location.pathname === groupPathname || childPathnames.includes(location.pathname);
  const [expanded, setExpanded] = useState(isOnGroup);

  useEffect(() => {
    setExpanded(isOnGroup);
    // Intentionally keyed off the pathname itself, not `isOnGroup` (which
    // is derived from it on every render) — see the block comment above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname]);

  if (!item.children || collapsed) {
    return (
      <NavLink
        to={item.to}
        className={({ isActive }) => `sidebar-link${isActive ? " active" : ""}`}
        title={collapsed ? item.label : undefined}
      >
        <item.icon />
        {!collapsed && <span>{item.label}</span>}
      </NavLink>
    );
  }

  // Only the children that actually share the group's own pathname
  // participate in `?tab=` matching — a distinct-route child (Invoices)
  // is matched purely by pathname in isChildActive below instead.
  const tabChildren = item.children.filter((c) => pathnameOf(c.to) === groupPathname);
  const activeTabKey =
    location.pathname === groupPathname ? new URLSearchParams(location.search).get("tab") || tabChildren[0]?.tabKey : null;

  function isChildActive(child: SidebarNavChild): boolean {
    const childPath = pathnameOf(child.to);
    if (childPath !== groupPathname) return location.pathname === childPath;
    return activeTabKey === child.tabKey;
  }

  return (
    <div className="sidebar-nav-group">
      <div className={`sidebar-link sidebar-nav-group-toggle${isOnGroup ? " active" : ""}`}>
        <Link to={item.to} className="sidebar-nav-group-link">
          <item.icon />
          <span>{item.label}</span>
        </Link>
        <button
          type="button"
          className="sidebar-nav-chevron-btn"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          aria-label={expanded ? `Collapse ${item.label}` : `Expand ${item.label}`}
          title={expanded ? "Collapse" : "Expand"}
        >
          <ChevronDownIcon className={`sidebar-nav-chevron${expanded ? " expanded" : ""}`} />
        </button>
      </div>
      {expanded && (
        <div className="sidebar-nav-children">
          {item.children.map((child) => (
            <Link key={child.tabKey} to={child.to} className={`sidebar-sublink${isChildActive(child) ? " active" : ""}`}>
              {child.label}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
