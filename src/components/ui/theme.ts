import Database from "@lucide/solid/icons/database";
import FileText from "@lucide/solid/icons/file-text";
import Network from "@lucide/solid/icons/network";
import type { LucideIcon } from "@lucide/solid";
import type { AppMode } from "../../store/appModeStore";

/** Literal class strings per mode so Tailwind can see them. */
export type ModeTheme = {
  label: string;
  short: string;
  tagline: string;
  Icon: LucideIcon;
  text: string;
  solid: string;
  soft: string;
  dot: string;
  bar: string;
  ring: string;
  segActive: string;
  navActive: string;
  tabActive: string;
};

export const MODE_THEME = {
  pm2: {
    label: "PM2 / API",
    short: "PM2",
    tagline: "Endpoint latency, errors and cron runs",
    Icon: FileText,
    text: "text-blue-600 dark:text-blue-400",
    solid: "bg-blue-600 text-white hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-400",
    soft: "bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300",
    dot: "bg-blue-500",
    bar: "bg-blue-500/80 dark:bg-blue-400/70",
    ring: "focus:border-blue-500 focus:ring-blue-500/20",
    segActive: "bg-white text-blue-700 shadow-xs dark:bg-slate-950 dark:text-blue-300",
    navActive:
      "bg-blue-50 text-blue-800 ring-1 ring-blue-200/70 dark:bg-blue-950/40 dark:text-blue-200 dark:ring-blue-900/60",
    tabActive:
      "text-blue-700 shadow-[inset_0_-2px_0_var(--color-blue-600)] dark:text-blue-300 dark:shadow-[inset_0_-2px_0_var(--color-blue-400)]",
  },
  mongo: {
    label: "MongoDB",
    short: "MongoDB",
    tagline: "Slow queries, collection scans and index advice",
    Icon: Database,
    text: "text-emerald-600 dark:text-emerald-400",
    solid:
      "bg-emerald-600 text-white hover:bg-emerald-700 dark:bg-emerald-500 dark:text-emerald-950 dark:hover:bg-emerald-400",
    soft: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300",
    dot: "bg-emerald-500",
    bar: "bg-emerald-500/80 dark:bg-emerald-400/70",
    ring: "focus:border-emerald-500 focus:ring-emerald-500/20",
    segActive: "bg-white text-emerald-700 shadow-xs dark:bg-slate-950 dark:text-emerald-300",
    navActive:
      "bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200/70 dark:bg-emerald-950/40 dark:text-emerald-200 dark:ring-emerald-900/60",
    tabActive:
      "text-emerald-700 shadow-[inset_0_-2px_0_var(--color-emerald-600)] dark:text-emerald-300 dark:shadow-[inset_0_-2px_0_var(--color-emerald-400)]",
  },
  nginx: {
    label: "Nginx",
    short: "Nginx",
    tagline: "Traffic, status codes, clients and timings",
    Icon: Network,
    text: "text-violet-600 dark:text-violet-400",
    solid:
      "bg-violet-600 text-white hover:bg-violet-700 dark:bg-violet-500 dark:hover:bg-violet-400",
    soft: "bg-violet-50 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300",
    dot: "bg-violet-500",
    bar: "bg-violet-500/80 dark:bg-violet-400/70",
    ring: "focus:border-violet-500 focus:ring-violet-500/20",
    segActive: "bg-white text-violet-700 shadow-xs dark:bg-slate-950 dark:text-violet-300",
    navActive:
      "bg-violet-50 text-violet-800 ring-1 ring-violet-200/70 dark:bg-violet-950/40 dark:text-violet-200 dark:ring-violet-900/60",
    tabActive:
      "text-violet-700 shadow-[inset_0_-2px_0_var(--color-violet-600)] dark:text-violet-300 dark:shadow-[inset_0_-2px_0_var(--color-violet-400)]",
  },
} satisfies Record<AppMode, ModeTheme>;

export const MODES: AppMode[] = ["pm2", "mongo", "nginx"];
