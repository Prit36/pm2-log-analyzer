import {
  formatShare,
  formatDuration,
  formatMs,
  formatMsTick,
  formatNum,
} from "../../preferences/numbers";
import { createMemo, createSignal, For, isPending, Loading, Show } from "solid-js";
import { Download, Loader } from "../ui/icons";
import { errorRate } from "../../pm2/endpoints";
import type { AggregatedEndpoint } from "../../pm2/types";
import { binOf, LATENCY_BIN_COUNT } from "../../logs/latencyBins";
import { cn } from "../../utils/cn";
import { copyText } from "../ui/copyText";
import { daysInView, filteredEndpoints, sortedEndpoints } from "../../store/pm2Rows";
import {
  CopyButton,
  Inspector,
  inspectorCardClass,
  InspectorStats,
  PercentileStrip,
} from "../ui/Inspector";
import { buttonClass } from "../ui/primitives";
import { MethodBadge } from "../ui/Tag";
import { fetchEndpointTimeline } from "../../session/details";
import { LatencyHistogram } from "../charts/Histogram";
import { ChartEmpty, ChartTabs, chartColors } from "../charts/kit";
import { Pm2Timeline } from "./Pm2Charts";

/** Response-time bands on bin edges, so each share is exact rather than estimated. */
const BANDS = [
  { label: () => `Under ${formatMsTick(250)}`, from: 0, to: binOf(250), class: "bg-emerald-500" },
  {
    label: () => `${formatMsTick(250)} – ${formatMsTick(1000)}`,
    from: binOf(250),
    to: binOf(1000),
    class: "bg-blue-500",
  },
  {
    label: () => `${formatMsTick(1000)} – ${formatMsTick(5000)}`,
    from: binOf(1000),
    to: binOf(5000),
    class: "bg-amber-500",
  },
  {
    label: () => `${formatMsTick(5000)} and over`,
    from: binOf(5000),
    to: LATENCY_BIN_COUNT,
    class: "bg-rose-500",
  },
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
  // The request sits in an object so an export can await the same one the chart shows.
  const timelineRequest = createMemo(() => ({
    promise: fetchEndpointTimeline(row().method, row().path).catch(() => null),
  }));
  const timeline = createMemo(() => timelineRequest().promise);

  // Totals and ranks over the endpoints the filters keep, the same set the table ranks.
  const context = createMemo(() => {
    const r = row();
    const rows = filteredEndpoints().all;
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
    const order = sortedEndpoints();
    const index = order.findIndex((x) => x.key === row().key);
    if (index < 0) return undefined;
    const open = (target: AggregatedEndpoint | undefined) =>
      target && (() => props.onSelect(target.key));
    return {
      index,
      total: order.length,
      prev: open(order[index - 1]),
      next: open(order[index + 1]),
    };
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
        sub: `${formatShare(r.count, ctx.requests)} of traffic`,
        rank: of(ctx.rank.count, "requests"),
        tone: undefined,
      },
      {
        label: "Error rate",
        value: formatShare(r.errorCount, r.count),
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
        sub: `${formatShare(ctx.ownTime, ctx.time)} of total time`,
        rank: of(ctx.rank.time, "time spent"),
        tone: undefined,
      },
    ];
  };

  const [exporting, setExporting] = createSignal(false);
  // Reaching the button loads the export and starts its worker, so a click finds both ready.
  const warmExport = () => void import("../../export/pm2Endpoint").then((m) => m.warmXlsx());
  const exportEndpoint = async () => {
    setExporting(true);
    try {
      const { exportEndpoint } = await import("../../export/pm2Endpoint");
      await exportEndpoint(row(), context(), timelineRequest().promise);
    } finally {
      setExporting(false);
    }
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

  return (
    <Inspector
      noun="Endpoint"
      position={position()}
      onClose={() => props.onClose()}
      title={
        <div class="flex items-start gap-2.5">
          <span class="pt-0.5">
            <MethodBadge method={row().method} />
          </span>
          <h2 class="min-w-0 flex-1 font-mono-data text-[14px] leading-6 font-medium break-all text-slate-900 dark:text-slate-100">
            {row().path}
          </h2>
          <CopyButton label="Copy path" onCopy={() => void copyText(row().path, "Path copied")} />
          <button
            type="button"
            title="Export to Excel"
            disabled={exporting()}
            aria-busy={exporting() ? "true" : "false"}
            onPointerEnter={warmExport}
            onFocus={warmExport}
            onClick={() => void exportEndpoint()}
            class={cn(buttonClass, "h-7 shrink-0 px-2 text-xs")}
          >
            <Show when={exporting()} fallback={<Download class="size-3.5" aria-hidden="true" />}>
              <Loader class="size-3.5 animate-spin" aria-hidden="true" />
            </Show>
            Export
          </button>
        </div>
      }
    >
      <InspectorStats items={tiles()} />

      <Loading
        fallback={
          <div class={cn(inspectorCardClass, "animate-late")}>
            <ChartEmpty height={TIMELINE_HEIGHT + 64}>Loading timeline…</ChartEmpty>
          </div>
        }
      >
        <Show
          when={timeline()}
          fallback={
            <div class={inspectorCardClass}>
              <ChartEmpty height={TIMELINE_HEIGHT + 64}>Timeline unavailable.</ChartEmpty>
            </div>
          }
        >
          {(t) => (
            <Pm2Timeline
              testId="endpoint-timeline"
              class={cn(
                "animate-fade transition-opacity",
                isPending(() => timeline()) && "opacity-60",
              )}
              metric={metric()}
              days={t().dailyStats}
              hourly={t().hourlyStats}
              span={daysInView()}
              height={TIMELINE_HEIGHT}
              title={
                <ChartTabs
                  label="Endpoint chart"
                  kind="pm2"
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

      <section class={inspectorCardClass}>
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
        <PercentileStrip
          items={percentiles().map((p) => ({ label: p.label, value: formatMs(p.ms) }))}
          highlight="p95"
          highlightClass={{
            cell: "bg-blue-50/70 dark:bg-blue-950/30",
            value: "text-blue-700 dark:text-blue-300",
          }}
        />
      </section>

      <Show when={bands().total > 0}>
        <section class={cn(inspectorCardClass, "px-3.5 pt-2.5 pb-3")}>
          <h3 class="text-[13px] font-semibold text-slate-900 dark:text-slate-100">
            Requests by speed
          </h3>
          <div
            class="mt-2.5 flex h-2.5 gap-px overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800"
            aria-hidden="true"
          >
            <For each={bands().items} keyed={false}>
              {(band) => (
                <Show when={band().count > 0}>
                  <span
                    class={band().class}
                    style={{
                      width: `${(band().count / bands().total) * 100}%`,
                      "min-width": "3px",
                    }}
                  />
                </Show>
              )}
            </For>
          </div>
          <ul class="mt-3 grid grid-cols-1 gap-x-6 gap-y-1.5 sm:grid-cols-2">
            <For each={bands().items} keyed={false}>
              {(band) => (
                <li
                  class={cn(
                    "flex items-center gap-2 text-[12.5px]",
                    band().count === 0 && "opacity-50",
                  )}
                >
                  <span class={cn("size-2 shrink-0 rounded-sm", band().class)} aria-hidden="true" />
                  <span class="flex-1 text-slate-600 dark:text-slate-300">{band().label()}</span>
                  <span class="font-mono-data text-slate-500 tabular-nums dark:text-slate-400">
                    {formatNum(band().count)}
                  </span>
                  <span class="w-12 text-right font-mono-data font-medium text-slate-900 tabular-nums dark:text-slate-100">
                    {formatShare(band().count, bands().total)}
                  </span>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
    </Inspector>
  );
}
