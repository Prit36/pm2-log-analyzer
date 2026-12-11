import type { ReactNode } from "react";
import { useAnalysisStore } from "../../store/analysisStore";
import type { AppMode } from "../../store/appModeStore";
import { cn } from "../../utils/cn";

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

export function useChartColors(): ChartColors {
  return useAnalysisStore((s) => s.theme === "dark") ? DARK : LIGHT;
}

/** Recessive axis props: no axis or tick lines, small muted ticks. */
export function axisProps(c: ChartColors) {
  return {
    tick: { fontSize: 11, fill: c.tick },
    tickLine: false,
    axisLine: false,
  } as const;
}

export function xAxisProps(c: ChartColors) {
  return { ...axisProps(c), axisLine: { stroke: c.axis }, tickMargin: 6 } as const;
}

export const CHART_MARGIN = { top: 8, right: 8, bottom: 0, left: 0 };

/** Bars sit on their baseline with a rounded data end, capped at 24px. */
export const BAR = { maxBarSize: 24, isAnimationActive: false } as const;
export const BAR_TOP: [number, number, number, number] = [4, 4, 0, 0];

export type TooltipRow = {
  name: string;
  value: string;
  color?: string | undefined;
  kind?: "bar" | "line" | undefined;
};

/** Shared tooltip card: values lead, series names follow, keyed by a small mark. */
export function TooltipCard({ title, rows }: { title: ReactNode; rows: TooltipRow[] }) {
  return (
    <div className="min-w-40 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs shadow-lg shadow-slate-900/10 dark:border-slate-700 dark:bg-slate-900 dark:shadow-black/40">
      <div className="mb-1 font-medium text-slate-500 dark:text-slate-400">{title}</div>
      <ul className="flex flex-col gap-0.5">
        {rows.map((row) => (
          <li key={row.name} className="flex items-center gap-2">
            {row.color && (
              <span
                aria-hidden
                className={cn("shrink-0", row.kind === "line" ? "h-0.5 w-3" : "size-2 rounded-sm")}
                style={{ background: row.color }}
              />
            )}
            <span className="font-mono-data font-semibold text-slate-900 tabular-nums dark:text-slate-100">
              {row.value}
            </span>
            <span className="truncate text-slate-500 dark:text-slate-400">{row.name}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export type LegendItem = { label: string; color: string; kind?: "bar" | "line" };

export function ChartLegend({ items }: { items: LegendItem[] }) {
  return (
    <ul className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
      {items.map((item) => (
        <li key={item.label} className="flex items-center gap-1.5">
          <span
            aria-hidden
            className={cn(item.kind === "line" ? "h-0.5 w-3" : "size-2 rounded-sm")}
            style={{ background: item.color }}
          />
          {item.label}
        </li>
      ))}
    </ul>
  );
}

/** A chart surface: one header row (title, meta, controls), then the plot. */
export function ChartCard({
  title,
  meta,
  controls,
  children,
  className,
  testId,
  id,
}: {
  title: ReactNode;
  meta?: ReactNode;
  controls?: ReactNode;
  children: ReactNode;
  className?: string | undefined;
  testId?: string;
  id?: string;
}) {
  return (
    <section
      id={id}
      data-testid={testId}
      className={cn(
        "flex min-w-0 scroll-mt-16 flex-col rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900",
        className,
      )}
    >
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3.5 pt-2.5 pb-1">
        {String(title) === title ? (
          <h2 className="text-[13px] font-semibold text-slate-900 dark:text-slate-100">{title}</h2>
        ) : (
          title
        )}
        {meta && (
          <span className="text-xs text-slate-500 tabular-nums dark:text-slate-400">{meta}</span>
        )}
        {controls && <div className="ml-auto flex flex-wrap items-center gap-2">{controls}</div>}
      </header>
      <div className="flex min-h-0 flex-1 flex-col px-2 pb-2">{children}</div>
    </section>
  );
}

/** Compact segmented control for chart-local views. */
export function ChartTabs<T extends string>({
  label,
  options,
  value,
  onChange,
  mode,
}: {
  label: string;
  options: { value: T; label: string; title?: string; testId?: string }[];
  value: T;
  onChange: (value: T) => void;
  mode: AppMode;
}) {
  const active = {
    pm2: "bg-white text-blue-700 shadow-xs dark:bg-slate-950 dark:text-blue-300",
    mongo: "bg-white text-emerald-700 shadow-xs dark:bg-slate-950 dark:text-emerald-300",
    nginx: "bg-white text-violet-700 shadow-xs dark:bg-slate-950 dark:text-violet-300",
  }[mode];
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex shrink-0 rounded-md bg-slate-100 p-0.5 dark:bg-slate-800/80"
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          title={option.title}
          data-testid={option.testId}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className={cn(
            "whitespace-nowrap rounded px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100",
            value === option.value && active,
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function ChartEmpty({ children, height }: { children: ReactNode; height: number }) {
  return (
    <div
      className="flex items-center justify-center text-[13px] text-slate-500 dark:text-slate-400"
      style={{ height }}
    >
      {children}
    </div>
  );
}

/** "12%" / "<0.1%" share of a total. */
export function share(part: number, total: number): string {
  if (total <= 0 || part <= 0) return "0%";
  const value = (part * 100) / total;
  if (value < 0.1) return "<0.1%";
  return `${value.toFixed(value >= 10 ? 0 : 1)}%`;
}
