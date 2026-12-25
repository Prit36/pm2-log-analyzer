/** The light and the dark look. A script in `index.html` sets the first one before the page shows. */

import { createSignal } from "solid-js";
import { preferencesState, preferencesStore, type Theme } from "./preferences";

const darkQuery = matchMedia("(prefers-color-scheme: dark)");
const [isSystemDark, setSystemDark] = createSignal(darkQuery.matches, { ownedWrite: true });

/** Whether the page is dark. */
export const isDark = () =>
  preferencesState.theme === "system" ? isSystemDark() : preferencesState.theme === "dark";

export function setTheme(theme: Theme): void {
  const dark = theme === "system" ? darkQuery.matches : theme === "dark";
  const { classList } = document.documentElement;
  const apply = () => {
    classList.toggle("dark", dark);
    setSystemDark(darkQuery.matches);
    preferencesStore.getState().setPreferences({ theme });
  };
  // Cross-fades the window (see index.css); older browsers switch at once.
  // Toggling again cuts the fade short, which rejects `ready`.
  if (dark !== classList.contains("dark") && "startViewTransition" in document)
    document.startViewTransition(apply).ready.catch(() => {});
  else apply();
}

darkQuery.addEventListener("change", () => {
  if (preferencesStore.getState().theme === "system") setTheme("system");
});
