import { useTheme, type ThemePreference } from "../lib/theme";
import { MonitorIcon, MoonIcon, SunIcon } from "./icons";

const OPTIONS: { value: ThemePreference; label: string; Icon: typeof SunIcon }[] = [
  { value: "light", label: "Light mode", Icon: SunIcon },
  { value: "dark", label: "Dark mode", Icon: MoonIcon },
  { value: "system", label: "Match my device", Icon: MonitorIcon },
];

/**
 * Switch between light mode, dark mode and "match my device". `segmented` shows all three as a small button group
 * (sidebar footer, login pages); `icon` is a single button that steps through them (the collapsed sidebar rail).
 * The choice is remembered in this browser (src/lib/theme.ts).
 */
export default function ThemeToggle({ variant = "segmented" }: { variant?: "segmented" | "icon" }) {
  const { preference, setPreference } = useTheme();

  if (variant === "icon") {
    const index = OPTIONS.findIndex((o) => o.value === preference);
    const current = OPTIONS[index] ?? OPTIONS[2]!;
    const next = OPTIONS[(index + 1) % OPTIONS.length]!;
    return (
      <button
        type="button"
        className="sidebar-icon-btn"
        onClick={() => setPreference(next.value)}
        title={`${current.label} — click for ${next.label.toLowerCase()}`}
        aria-label={`Color theme: ${current.label}. Switch to ${next.label.toLowerCase()}.`}
      >
        <current.Icon />
      </button>
    );
  }

  return (
    <div className="theme-toggle" role="group" aria-label="Color theme">
      {OPTIONS.map(({ value, label, Icon }) => (
        <button
          key={value}
          type="button"
          className={`theme-toggle-btn${preference === value ? " active" : ""}`}
          aria-pressed={preference === value}
          title={label}
          aria-label={label}
          onClick={() => setPreference(value)}
        >
          <Icon />
        </button>
      ))}
    </div>
  );
}
