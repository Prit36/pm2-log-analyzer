import Database from "@lucide/solid/icons/database";
import FileText from "@lucide/solid/icons/file-text";
import Network from "@lucide/solid/icons/network";
import type { LucideIcon } from "@lucide/solid";
import type { AppMode } from "../../store/appModeStore";
import { preferencesState } from "../../store/preferencesStore";

/** The sliding pill behind the picked button of a segmented control. */
export const TAB_PILL =
  "slide-highlight before:rounded-md before:bg-white before:shadow-xs dark:before:bg-slate-950";

/** A table row's height; compact rows fit more in the same space. */
export const rowPx = (height: number) =>
  preferencesState.rows === "compact" ? Math.round(height * 0.84) : height;

/** Literal class strings per mode so Tailwind can see them. */
export type ModeTheme = {
  label: string;
  short: string;
  Icon: LucideIcon;
  text: string;
  solid: string;
  soft: string;
  dot: string;
  bar: string;
  ring: string;
  segActive: string;
  tabLine: string;
};

export const MODE_THEME = {
  pm2: {
    label: "PM2 / API",
    short: "PM2",
    Icon: FileText,
    text: "text-blue-600 dark:text-blue-400",
    solid: "bg-blue-600 text-white hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-400",
    soft: "bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300",
    dot: "bg-blue-500",
    bar: "bg-blue-500/80 dark:bg-blue-400/70",
    ring: "focus:border-blue-500 focus:ring-blue-500/20",
    segActive: "text-blue-700 dark:text-blue-300",
    tabLine: "before:bg-blue-600 dark:before:bg-blue-400",
  },
  mongo: {
    label: "MongoDB",
    short: "MongoDB",
    Icon: Database,
    text: "text-emerald-600 dark:text-emerald-400",
    solid:
      "bg-emerald-600 text-white hover:bg-emerald-700 dark:bg-emerald-500 dark:text-emerald-950 dark:hover:bg-emerald-400",
    soft: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300",
    dot: "bg-emerald-500",
    bar: "bg-emerald-500/80 dark:bg-emerald-400/70",
    ring: "focus:border-emerald-500 focus:ring-emerald-500/20",
    segActive: "text-emerald-700 dark:text-emerald-300",
    tabLine: "before:bg-emerald-600 dark:before:bg-emerald-400",
  },
  nginx: {
    label: "Nginx",
    short: "Nginx",
    Icon: Network,
    text: "text-violet-600 dark:text-violet-400",
    solid:
      "bg-violet-600 text-white hover:bg-violet-700 dark:bg-violet-500 dark:hover:bg-violet-400",
    soft: "bg-violet-50 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300",
    dot: "bg-violet-500",
    bar: "bg-violet-500/80 dark:bg-violet-400/70",
    ring: "focus:border-violet-500 focus:ring-violet-500/20",
    segActive: "text-violet-700 dark:text-violet-300",
    tabLine: "before:bg-violet-600 dark:before:bg-violet-400",
  },
} satisfies Record<AppMode, ModeTheme>;

export const MODES: AppMode[] = ["pm2", "mongo", "nginx"];
