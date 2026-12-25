import { For } from "solid-js";
import type { LogKind } from "../../logs/kind";
import { cn } from "../../utils/cn";
import { fillGaps } from "../../preferences/timeBuckets";
import { Sparkline } from "./primitives";

export type KpiItem = { label: string; value: string; detail: string; tone?: string | undefined };

/** Columns per number of tiles, and how an odd tile out fills the rest of its row. */
const LAYOUT = new Map([
  [3, { grid: "sm:grid-cols-3", last: "last:col-span-2 sm:last:col-span-1" }],
  [4, { grid: "sm:grid-cols-4", last: "" }],
  [5, { grid: "sm:grid-cols-3 xl:grid-cols-5", last: "last:col-span-2 xl:last:col-span-1" }],
  [6, { grid: "sm:grid-cols-3 2xl:grid-cols-6", last: "" }],
]);

const SPARK = {
  pm2: { stroke: "stroke-blue-600 dark:stroke-blue-400", fill: "fill-blue-500/15" },
  mongo: { stroke: "stroke-emerald-600 dark:stroke-emerald-400", fill: "fill-emerald-500/15" },
  nginx: { stroke: "stroke-violet-600 dark:stroke-violet-400", fill: "fill-violet-500/15" },
} satisfies Record<LogKind, { stroke: string; fill: string }>;

/** Headline figures: one lead tile with its curve over time, then the supporting numbers. */
export function KpiCard(props: {
  kind: LogKind;
  label: string;
  testId: string;
  lead: {
    label: string;
    aside: string;
    value: string;
    trend: readonly { t: number; count: number }[];
    /** Milliseconds per point of the trend. */
    step: number;
  };
  items: KpiItem[];
}) {
  const trend = () => {
    const points = props.lead.trend.map(({ t, count }) => ({ t, count }));
    return fillGaps(points, props.lead.step, (t) => ({ t, count: 0 })).map(({ count }) => count);
  };
  const layout = () => LAYOUT.get(props.items.length);
  return (
    <section
      data-testid={props.testId}
      aria-label={props.label}
      class="grid gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 lg:grid-cols-[minmax(15rem,1fr)_4fr] dark:border-slate-800 dark:bg-slate-800"
    >
      <div class="flex flex-col bg-white px-3.5 pt-3 pb-2 dark:bg-slate-900">
        <div class="flex items-baseline justify-between gap-3">
          <span class="text-xs font-medium text-slate-500 dark:text-slate-400">
            {props.lead.label}
          </span>
          <span class="text-xs text-slate-500 tabular-nums dark:text-slate-400">
            {props.lead.aside}
          </span>
        </div>
        <span class="mt-1 font-mono-data text-2xl font-semibold tracking-tight text-slate-900 tabular-nums dark:text-white">
          {props.lead.value}
        </span>
        <Sparkline
          values={trend()}
          strokeClass={SPARK[props.kind].stroke}
          fillClass={SPARK[props.kind].fill}
          class="mt-auto h-auto max-h-14 min-h-6 flex-[1_1_1.5rem]"
        />
      </div>
      <div class={cn("grid grid-cols-2 gap-px", layout()?.grid)}>
        <For each={props.items} keyed={false}>
          {(item) => (
            <div
              class={cn(
                "flex min-w-0 flex-col bg-white px-3.5 py-3 dark:bg-slate-900",
                layout()?.last,
              )}
            >
              <span class="truncate text-xs font-medium text-slate-500 dark:text-slate-400">
                {item().label}
              </span>
              <span
                class={cn(
                  "mt-1 truncate font-mono-data text-2xl font-semibold tracking-tight text-slate-900 tabular-nums dark:text-white",
                  item().tone,
                )}
              >
                {item().value}
              </span>
              <span
                title={item().detail}
                class="mt-0.5 truncate text-xs text-slate-500 tabular-nums dark:text-slate-400"
              >
                {item().detail}
              </span>
            </div>
          )}
        </For>
      </div>
    </section>
  );
}
