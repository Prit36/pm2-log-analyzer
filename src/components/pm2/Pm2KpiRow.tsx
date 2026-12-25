import { For, Show } from "solid-js";
import { errorLevel } from "../../logs/tones";
import { pm2State } from "../../store/pm2Store";
import { formatShare, formatMs, formatNum } from "../../preferences/numbers";
import { cn } from "../../utils/cn";
import { Sparkline } from "../ui/primitives";

type Tile = {
  label: string;
  value: string;
  detail: string;
  tone?: string | undefined;
  trend?: number[];
  trendStroke?: string;
  trendFill?: string;
};

const LEVEL_CLASS = {
  good: "text-emerald-600 dark:text-emerald-400",
  warn: "text-amber-600 dark:text-amber-400",
  bad: "text-rose-600 dark:text-rose-400",
};

/** Headline numbers, each with the hour-of-day shape behind it. */
export function Pm2KpiRow() {
  return <Show when={pm2State.result}>{(result) => <Tiles tiles={tilesFor(result())} />}</Show>;
}

function tilesFor(result: NonNullable<typeof pm2State.result>): Tile[] {
  const summary = result.summary;
  const endpoints = result.api.length;
  const cron = result.cronSummary;

  const rate = summary.matched > 0 ? summary.errors / summary.matched : 0;
  const tiles: Tile[] = [
    {
      label: "Requests",
      value: formatNum(summary.matched),
      detail: `${formatNum(endpoints)} endpoints`,
      trend: result.hourlyStats.map((h) => h.count),
      trendStroke: "stroke-blue-500",
      trendFill: "fill-blue-500/10",
    },
    {
      label: "Error rate",
      value: formatShare(summary.errors, summary.matched),
      detail: `${formatNum(summary.errors)} responses ≥ 400`,
      tone: LEVEL_CLASS[errorLevel(rate)],
      trend: result.hourlyStats.map((h) => (h.count > 0 ? h.errorCount / h.count : 0)),
      trendStroke: "stroke-rose-500",
      trendFill: "fill-rose-500/10",
    },
    {
      label: "p95 latency",
      value: formatMs(summary.p95Ms),
      detail: `avg ${formatMs(summary.avg)} · max ${formatMs(summary.max)}`,
      tone: "text-blue-600 dark:text-blue-400",
      trend: result.hourlyStats.map((h) => h.p95Ms),
      trendStroke: "stroke-blue-500",
      trendFill: "fill-blue-500/10",
    },
    {
      label: "Slow (≥ 3 s)",
      value: formatNum(summary.slow),
      detail: `${formatShare(summary.slow, summary.matched)} of requests`,
      tone: summary.slow > 0 ? "text-amber-600 dark:text-amber-400" : undefined,
    },
  ];
  if (cron && cron.starts + cron.dones + cron.fails > 0) {
    tiles.push({
      label: "Cron jobs",
      value: formatNum(cron.jobs),
      detail: cron.fails > 0 ? `${formatNum(cron.fails)} failed runs` : "no failed runs",
      tone: cron.fails > 0 ? "text-rose-600 dark:text-rose-400" : undefined,
    });
  }

  return tiles;
}

function Tiles(props: { tiles: Tile[] }) {
  return (
    <section
      data-testid="kpi-row"
      aria-label="Summary"
      class={cn(
        "grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 dark:border-slate-800 dark:bg-slate-800",
        props.tiles.length === 5 ? "md:grid-cols-3 xl:grid-cols-5" : "md:grid-cols-4",
      )}
    >
      <For each={props.tiles} keyed={false}>
        {(t) => (
          <div
            class={cn(
              "flex min-w-0 flex-col bg-white px-3.5 pt-2.5 pb-1.5 dark:bg-slate-900",
              props.tiles.length === 5 && "max-xl:last:col-span-2",
            )}
          >
            <span class="text-xs font-medium text-slate-500 dark:text-slate-400">{t().label}</span>
            <span
              class={cn(
                "mt-1 font-mono-data text-2xl font-semibold tracking-tight tabular-nums text-slate-900 dark:text-white",
                t().tone,
              )}
            >
              {t().value}
            </span>
            <span class="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
              {t().detail}
            </span>
            <div class="mt-auto pt-1">
              <Show
                when={t().trend && t().trendStroke && t().trendFill}
                fallback={<div class="h-6" />}
              >
                <Sparkline
                  values={t().trend ?? []}
                  strokeClass={t().trendStroke ?? ""}
                  fillClass={t().trendFill ?? ""}
                  class="h-6"
                />
              </Show>
            </div>
          </div>
        )}
      </For>
    </section>
  );
}
