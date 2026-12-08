import { createContext, useContext, useState, type ReactNode } from "react";
import { ChevronDownIcon } from "./icons";

/**
 * The strip of legends under the Shipments table (2026-11-25, explicit request: "an option to open and close the
 * whole explanation of the legends, so we can see at least one more order of the table").
 *
 * Collapsed, each legend shows only its colour sample and a short title on one line, and the table frame above grows
 * into the freed space (the frame absorbs whatever height is left — see .sheet in styles.css). The choice is
 * remembered per browser; storage that is blocked (private windows) just starts expanded each time.
 *
 * Renders nothing when no legend applies to the rows on screen, so the toggle never shows on its own.
 */
const STORAGE_KEY = "osa_legends_collapsed";

const LegendCollapsedContext = createContext(false);

/** True while the legend strip is collapsed — each legend then shows only its short title. */
export function useLegendCollapsed(): boolean {
  return useContext(LegendCollapsedContext);
}

function readStored(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export default function TableLegends({ visible, children }: { visible: boolean; children: ReactNode }) {
  const [collapsed, setCollapsed] = useState(readStored);
  if (!visible) return null;

  function toggle() {
    const next = !collapsed;
    setCollapsed(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next ? "1" : "0");
    } catch {
      // Storage unavailable — the choice just lasts for this page view.
    }
  }

  return (
    <LegendCollapsedContext.Provider value={collapsed}>
      <div className={`table-legends${collapsed ? " table-legends-collapsed" : ""}`}>
        <div className="table-legends-items">{children}</div>
        <button type="button" className="table-legends-toggle" aria-expanded={!collapsed} onClick={toggle}>
          {collapsed ? "Show legend details" : "Hide legend details"}
          {/* Points down while collapsed (details open below), flips up once they're shown. */}
          <ChevronDownIcon aria-hidden="true" className={`table-legends-chevron${collapsed ? "" : " table-legends-chevron-up"}`} />
        </button>
      </div>
    </LegendCollapsedContext.Provider>
  );
}
