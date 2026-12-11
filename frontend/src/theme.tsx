import { useEffect, useState } from "react";

// Visual theme switch. "classic" = the stylesheet as it always was; "liquid" = theme-liquid.css,
// which only applies under html[data-ot-theme="liquid"]. Per browser (localStorage), so trying
// it out or going back is one click and never touches anyone else's screen.
export type Theme = "classic" | "liquid";
const KEY = "ot_theme";

// Liquid is the default look; "classic" is remembered per browser once chosen.
export function getTheme(): Theme {
  try { return localStorage.getItem(KEY) === "classic" ? "classic" : "liquid"; } catch { return "liquid"; }
}
export function applyTheme(t: Theme) {
  if (t === "liquid") document.documentElement.dataset.otTheme = "liquid";
  else delete document.documentElement.dataset.otTheme;
}

export function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, setThemeState] = useState<Theme>(getTheme);
  useEffect(() => { applyTheme(theme); }, [theme]);
  const setTheme = (t: Theme) => {
    setThemeState(t);
    try { localStorage.setItem(KEY, t); } catch { /* private window */ }
  };
  return [theme, setTheme];
}

/** Small toggle for the top bar. */
export function ThemeToggle() {
  const [theme, setTheme] = useTheme();
  const liquid = theme === "liquid";
  return (
    <button
      className={`theme-toggle ${liquid ? "on" : ""}`}
      title={liquid ? "Switch back to the classic look" : "Try the Liquid look"}
      onClick={() => setTheme(liquid ? "classic" : "liquid")}
      aria-pressed={liquid}
    >
      <span className="theme-toggle-dot" />
      {liquid ? "Liquid" : "Classic"}
    </button>
  );
}
