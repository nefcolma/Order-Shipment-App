import { useSyncExternalStore } from "react";

/**
 * Light / dark theme (2026-10-30). The choice is per browser: "light", "dark", or "system" (follow the operating
 * system, which is also the default until someone picks one). It is applied as data-theme="light|dark" on <html>,
 * which src/styles.css turns into colours. index.html sets the attribute before first paint (so a dark-mode
 * person never sees a white flash); this module keeps it in sync afterwards and exposes it to React.
 */
export type ThemePreference = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

// Same key the inline script in index.html reads.
const STORAGE_KEY = "osa_theme";
const listeners = new Set<() => void>();

function readPreference(): ThemePreference {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return value === "light" || value === "dark" || value === "system" ? value : "system";
  } catch {
    // Private windows / blocked storage: just follow the system.
    return "system";
  }
}

function systemPrefersDark(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  return preference === "dark" || (preference === "system" && systemPrefersDark()) ? "dark" : "light";
}

function applyTheme(preference: ThemePreference): void {
  document.documentElement.setAttribute("data-theme", resolveTheme(preference));
}

function notify(): void {
  listeners.forEach((listener) => listener());
}

export function setThemePreference(preference: ThemePreference): void {
  try {
    localStorage.setItem(STORAGE_KEY, preference);
  } catch {
    // Not persisted — still applied for this visit.
  }
  applyTheme(preference);
  notify();
}

if (typeof window !== "undefined") {
  applyTheme(readPreference());
  // While following the system, an operating-system switch (e.g. automatic dark at night) applies right away.
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", () => {
    if (readPreference() === "system") {
      applyTheme("system");
      notify();
    }
  });
  // A choice made in another tab of the same browser.
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY) {
      applyTheme(readPreference());
      notify();
    }
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTheme(): { preference: ThemePreference; resolved: ResolvedTheme; setPreference: (p: ThemePreference) => void } {
  const preference = useSyncExternalStore(subscribe, readPreference, () => "system" as ThemePreference);
  return { preference, resolved: resolveTheme(preference), setPreference: setThemePreference };
}
