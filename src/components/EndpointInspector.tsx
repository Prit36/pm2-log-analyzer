import { createMemo, createSignal, For, isPending, Loading, Show } from "solid-js";
import ChevronDown from "@lucide/solid/icons/chevron-down";
import ChevronUp from "@lucide/solid/icons/chevron-up";
import Copy from "@lucide/solid/icons/copy";
import X from "@lucide/solid/icons/x";
import type { AggregatedEndpoint } from "../parser";
import { formatDuration, formatMs, formatNum } from "../utils/format";
import { binOf, LATENCY_BIN_COUNT } from "../utils/latencyBins";
import { cn } from "../utils/cn";
import { copyText, errorRate, filteredApi, formatRate, MethodBadge, sortedApi } from "./ApiTable";
import { fetchEndpointTimeline } from "../hooks/useParserWorker";
import { LatencyHistogram } from "./charts/Histogram";
import { ChartEmpty, ChartTabs, chartColors, share } from "./charts/kit";
import { pm2Days, Pm2Timeline } from "./Pm2Charts";

/** Response-time bands on bin edges, so each share is exact rather than estimated. */
const BANDS = [
  { label: "Under 250ms", from: 0, to: binOf(250), class: "bg-emerald-500" },
  { label: "250ms – 1s", from: binOf(250), to: binOf(1000), class: "bg-blue-500" },
  { label: "1s – 5s", from: binOf(1000), to: binOf(5000), class: "bg-amber-500" },
  { label: "5s and over", from: binOf(5000), to: LATENCY_BIN_COUNT, class: "bg-rose-500" },
];

/** 1-based rank of `value` among `rows` (largest first); ties share the better rank. */
function rankOf(
  rows: readonly AggregatedEndpoint[],
  value: number,
  of: (r: AggregatedEndpoint) => number,
) {
  let above = 0;
  for (const r of rows) if (of(r) > value) above++;
  return above + 1;
}

/** Plot height of the endpoint's timeline. */
const TIMELINE_HEIGHT = 170;

const iconButtonClass =
  "inline-flex size-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:pointer-events-none disabled:opacity-35 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100";

const cardClass =
  "rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900";

/**
 * Everything known about the selected endpoint: headline numbers ranked against the other
 * filtered endpoints, its latency histogram and percentiles, and how its requests split into
 * speed bands. Docked to the right edge and not modal, so the table keeps working beside it.
 */
export function EndpointInspector(props: {
  row: AggregatedEndpoint;
  onSelect: (key: string) => void;
  onClose: () => void;
}) {
  const c = chartColors;
  const row = () => props.row;
  const [metric, setMetric] = createSignal<"requests" | "latency">("requests");
  // Asked of the parser per endpoint; a new row (another endpoint, or new filters) asks again.
  const timeline = createMemo(() =>
    fetchEndpointTimeline(row().method, row().path).catch(() => null),
  );

  // Totals and ranks over the endpoints the filters keep, the same set the table ranks.
  const context = createMemo(() => {
    const r = row();
    const rows = filteredApi().all;
    let requests = 0;
    let time = 0;
    let errors = 0;
    for (const x of rows) {
      requests += x.count;
      time += x.count * x.avgMs;
      errors += x.errorCount;
    }
    const ownTime = r.count * r.avgMs;
    return {
      endpoints: rows.length,
      requests,
      time,
      errors,
      ownTime,
      rank: {
        count: rankOf(rows, r.count, (x) => x.count),
        time: rankOf(rows, ownTime, (x) => x.count * x.avgMs),
        p95: rankOf(rows, r.p95Ms, (x) => x.p95Ms),
        errors: r.errorCount > 0 ? rankOf(rows, r.errorCount, (x) => x.errorCount) : null,
      },
    };
  });

  // Position in table order, for previous / next.
  const position = createMemo(() => {
    const order = sortedApi();
    const index = order.findIndex((x) => x.key === row().key);
    return { index, total: order.length, prev: order[index - 1], next: order[index + 1] };
  });

  const bands = createMemo(() => {
    const bins = row().latencyBins;
    let total = 0;
    const counts = BANDS.map((band) => {
      let n = 0;
      for (let i = band.from; i < band.to; i++) n += bins[i] ?? 0;
      total += n;
      return n;
    });
    return { total, items: BANDS.map((band, i) => ({ ...band, count: counts[i]! })) };
  });

  const tiles = () => {
    const r = row();
    const ctx = context();
    const rate = errorRate(r);
    const of = (rank: number | null, by: string) =>
      rank == null
        ? null
        : {
            text: `#${formatNum(rank)}`,
            title: `Rank ${formatNum(rank)} of ${formatNum(ctx.endpoints)} endpoints by ${by}`,
          };
    return [
      {
        label: "Requests",
        value: formatNum(r.count),
        sub: `${share(r.count, ctx.requests)} of traffic`,
        rank: of(ctx.rank.count, "requests"),
        tone: undefined,
      },
      {
        label: "Error rate",
        value: formatRate(rate),
        sub: `${formatNum(r.errorCount)} of ${formatNum(r.count)} failed`,
        rank: of(ctx.rank.errors, "errors"),
        tone:
          rate >= 0.05
            ? "text-rose-600 dark:text-rose-400"
            : rate > 0
              ? "text-amber-600 dark:text-amber-400"
              : undefined,
      },
      {
        label: "p95",
        value: formatMs(r.p95Ms),
        sub: `avg ${formatMs(r.avgMs)}`,
        rank: of(ctx.rank.p95, "p95"),
        tone: undefined,
      },
      {
        label: "Time spent",
        value: formatDuration(ctx.ownTime),
        sub: `${share(ctx.ownTime, ctx.time)} of total time`,
        rank: of(ctx.rank.time, "time spent"),
        tone: undefined,
      },
    ];
  };

  const percentiles = () => [
    { label: "min", ms: row().minMs },
    { label: "avg", ms: row().avgMs },
    { label: "p50", ms: row().p50Ms },
    { label: "p90", ms: row().p90Ms },
    { label: "p95", ms: row().p95Ms },
    { label: "p99", ms: row().p99Ms },
    { label: "max", ms: row().maxMs },
  ];

  const go = (target: AggregatedEndpoint | undefined) => {
    if (target) props.onSelect(target.key);
  };

  return (
    <aside
      aria-label="Selected endpoint"
      onKeyDown={(e) => {
        if (e.key === "Escape") props.onClose();
      }}
      class="fixed inset-y-0 right-0 z-30 flex w-full flex-col border-l border-slate-200 bg-slate-50 shadow-2xl shadow-slate-900/15 sm:w-[34rem] 2xl:w-[38rem] dark:border-slate-800 dark:bg-slate-950 dark:shadow-black/50"
    >
      <header class="border-b border-slate-200 bg-white px-4 pt-2.5 pb-3.5 dark:border-slate-800 dark:bg-slate-900">
        <div class="flex items-center gap-1">
          <span class="text-xs text-slate-500 tabular-nums dark:text-slate-400">
            <Show when={position().index >= 0} fallback="Endpoint">
              Endpoint {formatNum(position().index + 1)} of {formatNum(position().total)}
            </Show>
          </span>
          <div class="ml-auto flex items-center gap-0.5">
            <button
              type="button"
              aria-label="Previous endpoint"
              title="Previous endpoint"
              disabled={!position().prev}
              onClick={() => go(position().prev)}
              class={iconButtonClass}
            >
              <ChevronUp class="size-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="Next endpoint"
              title="Next endpoint"
              disabled={!position().next}
              onClick={() => go(position().next)}
              class={iconButtonClass}
            >
              <ChevronDown class="size-4" aria-hidden="true" />
            </button>
            <span class="mx-1 h-4 w-px bg-slate-200 dark:bg-slate-700" aria-hidden="true" />
            <button
              type="button"
              aria-label="Close endpoint details"
              title="Close (Esc)"
              onClick={() => props.onClose()}
              class={iconButtonClass}
            >
              <X class="size-4" aria-hidden="true" />
            </button>
          </div>
        </div>
        <div class="mt-2 flex items-start gap-2.5">
          <span class="pt-0.5">
            <MethodBadge method={row().method} />
          </span>
          <h2 class="min-w-0 flex-1 font-mono-data text-[14px] leading-6 font-medium break-all text-slate-900 dark:text-slate-100">
            {row().path}
          </h2>
          <button
            type="button"
            aria-label="Copy path"
            title="Copy path"
            onClick={() => void copyText(row().path, "Path copied")}
            class={iconButtonClass}
          >
            <Copy class="size-3.5" aria-hidden="true" />
          </button>
        </div>
      </header>

      <div class="flex flex-1 flex-col gap-3 overflow-y-auto p-3 sm:p-4">
        <dl class="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <For each={tiles()}>
            {(tile) => (
              <div class={cn(cardClass, "min-w-0 px-3 py-2.5")}>
                <div class="flex items-center justify-between gap-2">
                  <dt class="truncate text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    {tile.label}
                  </dt>
                  <Show when={tile.rank}>
                    {(rank) => (
                      <span
                        title={rank().title}
                        class="shrink-0 rounded bg-slate-100 px-1 font-mono-data text-[10.5px] text-slate-600 tabular-nums dark:bg-slate-800 dark:text-slate-300"
                      >
                        {rank().text}
                      </span>
                    )}
                  </Show>
                </div>
                <dd
                  class={cn(
                    "mt-1 truncate font-mono-data text-lg font-semibold text-slate-900 tabular-nums dark:text-white",
                    tile.tone,
                  )}
                >
                  {tile.value}
                </dd>
                <dd class="truncate text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                  {tile.sub}
                </dd>
              </div>
            )}
          </For>
        </dl>

        <Loading
          fallback={
            <div class={cardClass}>
              <ChartEmpty height={TIMELINE_HEIGHT + 64}>Loading timeline…</ChartEmpty>
            </div>
          }
        >
          <Show
            when={timeline()}
            fallback={
              <div class={cardClass}>
                <ChartEmpty height={TIMELINE_HEIGHT + 64}>Timeline unavailable.</ChartEmpty>
              </div>
            }
          >
            {(t) => (
              <Pm2Timeline
                testId="endpoint-timeline"
                class={cn("transition-opacity", isPending(() => timeline()) && "opacity-60")}
                metric={metric()}
                days={t().dailyStats}
                hourly={t().hourlyStats}
                span={pm2Days()}
                height={TIMELINE_HEIGHT}
                title={
                  <ChartTabs
                    label="Endpoint chart"
                    mode="pm2"
                    value={metric()}
                    onChange={setMetric}
                    options={[
                      { value: "requests", label: "Requests" },
                      { value: "latency", label: "Latency" },
                    ]}
                  />
                }
              />
            )}
          </Show>
        </Loading>

        <section class={cardClass}>
          <header class="flex items-center gap-3 px-3.5 pt-2.5 pb-1">
            <h3 class="text-[13px] font-semibold text-slate-900 dark:text-slate-100">
              Response time distribution
            </h3>
            <span class="text-xs text-slate-500 tabular-nums dark:text-slate-400">
              {formatNum(bands().total)} requests
            </span>
          </header>
          <div class="flex flex-col px-2 pb-2">
            <LatencyHistogram
              bins={row().latencyBins}
              color={c().accent.pm2}
              unit="requests"
              height={190}
              markers={[
                { label: "p50", ms: row().p50Ms },
                { label: "p95", ms: row().p95Ms },
                { label: "p99", ms: row().p99Ms },
              ]}
            />
          </div>
          <dl class="grid grid-cols-4 border-t border-slate-100 sm:grid-cols-7 dark:border-slate-800">
            <For each={percentiles()}>
              {(p) => (
                <div
                  class={cn(
                    "px-3 py-2 sm:px-2 sm:text-center",
                    p.label === "p95" && "bg-blue-50/70 dark:bg-blue-950/30",
                  )}
                >
                  <dt class="font-mono-data text-[11px] text-slate-500 dark:text-slate-400">
                    {p.label}
                  </dt>
                  <dd
                    class={cn(
                      "font-mono-data text-[13px] tabular-nums",
                      p.label === "p95"
                        ? "font-semibold text-blue-700 dark:text-blue-300"
                        : "text-slate-800 dark:text-slate-200",
                    )}
                  >
                    {formatMs(p.ms)}
                  </dd>
                </div>
              )}
            </For>
          </dl>
        </section>

        <Show when={bands().total > 0}>
          <section class={cn(cardClass, "px-3.5 pt-2.5 pb-3")}>
            <h3 class="text-[13px] font-semibold text-slate-900 dark:text-slate-100">
              Requests by speed
            </h3>
            <div
              class="mt-2.5 flex h-2.5 gap-px overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800"
              aria-hidden="true"
            >
              <For each={bands().items}>
                {(band) => (
                  <Show when={band.count > 0}>
                    <span
                      class={band.class}
                      style={{
                        width: `${(band.count / bands().total) * 100}%`,
                        "min-width": "3px",
                      }}
                    />
                  </Show>
                )}
              </For>
            </div>
            <ul class="mt-3 grid grid-cols-1 gap-x-6 gap-y-1.5 sm:grid-cols-2">
              <For each={bands().items}>
                {(band) => (
                  <li
                    class={cn(
                      "flex items-center gap-2 text-[12.5px]",
                      band.count === 0 && "opacity-50",
                    )}
                  >
                    <span class={cn("size-2 shrink-0 rounded-sm", band.class)} aria-hidden="true" />
                    <span class="flex-1 text-slate-600 dark:text-slate-300">{band.label}</span>
                    <span class="font-mono-data text-slate-500 tabular-nums dark:text-slate-400">
                      {formatNum(band.count)}
                    </span>
                    <span class="w-12 text-right font-mono-data font-medium text-slate-900 tabular-nums dark:text-slate-100">
                      {share(band.count, bands().total)}
                    </span>
                  </li>
                )}
              </For>
            </ul>
          </section>
        </Show>
      </div>
    </aside>
  );
}
