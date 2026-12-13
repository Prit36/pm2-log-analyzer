import { children, createContext, For, Show, useContext } from "solid-js";
import type { JSX } from "@solidjs/web";
import { analysisState } from "../../store/analysisStore";
import type { AppMode } from "../../store/appModeStore";
import { ariaBool } from "../../utils/aria";
import { cn } from "../../utils/cn";
import { decimal } from "../../utils/format";
import { MODE_THEME, TAB_PILL } from "../ui/theme";

/**
 * Chart colors, light and dark stepped separately (checked with the dataviz palette
 * validator against white and slate-900). Text never takes a series color.
 */
const LIGHT = {
  surface: "#ffffff",
  grid: "#eef0f3",
  axis: "#cbd5e1",
  tick: "#64748b",
  text: "#0f172a",
  muted: "#64748b",
  accent: { pm2: "#257de0", mongo: "#059669", nginx: "#6a4ce2" },
  /** p50 / p95 / p99: one hue, light to dark. */
  pct: ["#84b9f3", "#257de0", "#0f4a96"],
  warn: "#f2a600",
  error: "#dc3c3d",
  indexed: "#257de0",
  collscan: "#f47230",
};

const DARK: typeof LIGHT = {
  surface: "#0f172a",
  grid: "#1e293b",
  axis: "#334155",
  tick: "#94a3b8",
  text: "#f1f5f9",
  muted: "#94a3b8",
  accent: { pm2: "#338ced", mongo: "#10b981", nginx: "#9887ef" },
  pct: ["#1757ac", "#338ced", "#9dc8f7"],
  warn: "#d28e05",
  error: "#dc3c3d",
  indexed: "#338ced",
  collscan: "#e76624",
};

export type ChartColors = typeof LIGHT;

/** Current chart colors; reactive to the theme when read in a tracking scope. */
export function chartColors(): ChartColors {
  return analysisState.theme === "dark" ? DARK : LIGHT;
}

/** Plot insets shared by the cartesian charts (px). */
export const CHART_MARGIN = { top: 8, right: 8, bottom: 0, left: 0 };
/** Height of the x-axis label row under a plot. */
export const X_AXIS_HEIGHT = 22;

export type TooltipRow = {
  name: string;
  value: string;
  color?: string | undefined;
  kind?: "bar" | "line" | undefined;
};

/** Shared tooltip card: values lead, series names follow, keyed by a small mark. */
export function TooltipCard(props: { title: JSX.Element; rows: TooltipRow[] }) {
  return (
    <div class="min-w-40 animate-fade rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs shadow-lg shadow-slate-900/10 dark:border-slate-700 dark:bg-slate-900 dark:shadow-black/40">
      <div class="mb-1 font-medium text-slate-500 dark:text-slate-400">{props.title}</div>
      <ul class="flex flex-col gap-0.5">
        <For each={props.rows} keyed={false}>
          {(row) => (
            <li class="flex items-center gap-2">
              <Show when={row().color}>
                <span
                  aria-hidden="true"
                  class={cn("shrink-0", row().kind === "line" ? "h-0.5 w-3" : "size-2 rounded-sm")}
                  style={{ background: row().color }}
                />
              </Show>
              <span class="font-mono-data font-semibold text-slate-900 tabular-nums dark:text-slate-100">
                {row().value}
              </span>
              <span class="truncate text-slate-500 dark:text-slate-400">{row().name}</span>
            </li>
          )}
        </For>
      </ul>
    </div>
  );
}

/** Glides hover marks between points instead of jumping (off under reduced motion). */
export const HOVER_MOTION = "transition-transform duration-150 ease-out";

/**
 * Positions a tooltip beside a point inside a `relative` chart box, flipping to the
 * left of the point past the middle so it never leaves the box sideways. It glides to
 * each new point rather than jumping.
 */
export function FloatingTooltip(props: {
  x: number;
  y: number;
  width: number;
  children: JSX.Element;
}) {
  return (
    <div
      class={cn("pointer-events-none absolute top-0 left-0 z-20", HOVER_MOTION)}
      style={{
        transform: `translate(${Math.round(props.x)}px, ${Math.round(props.y)}px) translateX(${
          props.x > props.width / 2 ? "calc(-100% - 12px)" : "12px"
        })`,
      }}
    >
      {props.children}
    </div>
  );
}

export type LegendItem = { label: string; color: string; kind?: "bar" | "line" };

export function ChartLegend(props: { items: LegendItem[] }) {
  return (
    <ul class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
      <For each={props.items} keyed={false}>
        {(item) => (
          <li class="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              class={cn(item().kind === "line" ? "h-0.5 w-3" : "size-2 rounded-sm")}
              style={{ background: item().color }}
            />
            {item().label}
          </li>
        )}
      </For>
    </ul>
  );
}

const cardClass =
  "min-w-0 rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900";

const InTabs = createContext(false);

/**
 * A chart card headed by tabs. The card and its tabs stay while the chart under them changes; the
 * ChartCard inside adds its meta and controls to the tabs' row and leaves out its own title.
 */
export function TabbedCard(props: { tabs: JSX.Element; children: JSX.Element }) {
  return (
    <section class={cn(cardClass, "flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-2.5")}>
      <div class="ml-3.5 flex">{props.tabs}</div>
      <InTabs value={true}>{props.children}</InTabs>
    </section>
  );
}

/** A chart surface: one header row (title, meta, controls), then the plot. */
export function ChartCard(props: {
  title: JSX.Element;
  meta?: JSX.Element;
  controls?: JSX.Element;
  children: JSX.Element;
  class?: string | undefined;
  testId?: string | undefined;
  id?: string;
}) {
  const title = children(() => props.title);
  const meta = children(() => props.meta);
  const controls = children(() => props.controls);
  const metaLine = () => (
    <Show when={meta()}>
      <span class="text-xs text-slate-500 tabular-nums dark:text-slate-400">{meta()}</span>
    </Show>
  );
  if (useContext(InTabs))
    return (
      <div class="contents" data-testid={props.testId}>
        {metaLine()}
        <Show when={controls()}>
          <div class="mr-3.5 ml-auto flex flex-wrap items-center gap-2">{controls()}</div>
        </Show>
        <div class="-mt-0.5 flex min-w-0 basis-full animate-fade flex-col px-2 pb-2">
          {props.children}
        </div>
      </div>
    );
  return (
    <section
      id={props.id}
      data-testid={props.testId}
      class={cn(cardClass, "flex scroll-mt-16 flex-col", props.class)}
    >
      <header class="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3.5 pt-2.5 pb-1">
        <Show when={String(title()) === title()} fallback={title()}>
          <h2 class="text-[13px] font-semibold text-slate-900 dark:text-slate-100">{title()}</h2>
        </Show>
        {metaLine()}
        <Show when={controls()}>
          <div class="ml-auto flex flex-wrap items-center gap-2">{controls()}</div>
        </Show>
      </header>
      <div class="flex min-h-0 flex-1 flex-col px-2 pb-2">{props.children}</div>
    </section>
  );
}

/** Compact segmented control for chart-local views. */
export function ChartTabs<T extends string>(props: {
  label: string;
  options: { value: T; label: string; testId?: string }[];
  value: T;
  onChange: (value: T) => void;
  mode: AppMode;
}) {
  return (
    <div
      role="group"
      aria-label={props.label}
      class={cn(
        "inline-flex shrink-0 rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800/80",
        TAB_PILL,
      )}
    >
      <For each={props.options} keyed={false}>
        {(option) => (
          <button
            type="button"
            data-testid={option().testId}
            aria-pressed={ariaBool(props.value === option().value)}
            onClick={() => props.onChange(option().value)}
            class={cn(
              "whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-medium text-slate-600 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100",
              props.value === option().value && MODE_THEME[props.mode].segActive,
            )}
          >
            {option().label}
          </button>
        )}
      </For>
    </div>
  );
}

export function ChartEmpty(props: { children: JSX.Element; height: number }) {
  return (
    <div
      class="flex items-center justify-center text-[13px] text-slate-500 dark:text-slate-400"
      style={{ height: `${props.height}px` }}
    >
      {props.children}
    </div>
  );
}

/** "12%" / "<0.1%" share of a total. */
export function share(part: number, total: number): string {
  if (total <= 0 || part <= 0) return "0%";
  const value = (part * 100) / total;
  return `${decimal(value < 0.1 ? "<0.1" : value.toFixed(value >= 10 ? 0 : 1))}%`;
}
