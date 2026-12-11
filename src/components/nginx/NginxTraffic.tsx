import { createMemo, createSignal, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { nginxState } from "../../store/nginxStore";
import type { NginxMetric, NginxResult, NginxTimeBucket } from "../../nginx/types";
import type { StatusFamily } from "../../parser";
import {
  formatBytes,
  formatCountAxisTick,
  formatMs,
  formatMsTick,
  formatNum,
} from "../../utils/format";
import { cn } from "../../utils/cn";
import { ariaBool } from "../../utils/aria";
import { ChartCard, ChartEmpty, ChartTabs, chartColors, share } from "../charts/kit";
import { Heatmap, type HeatmapRow } from "../charts/Heatmap";
import { LatencyHistogram } from "../charts/Histogram";
import { SyncedTimeline, type TimelinePanel, type TimelinePoint } from "../charts/SyncedTimeline";
import {
  bucketTime,
  DAY_MS,
  defaultGranularity,
  fillGaps,
  formatWeekdayDay,
  HOUR_MS,
  MAX_HOURLY_SPAN,
  type Granularity,
} from "../charts/time";
import { filterNginxStatusCode, updateNginxFilters } from "./NginxFilterBar";
import { NginxLatencyProfile } from "./NginxOverview";
import {
  bytesAxisUnit,
  formatBytesAxisTick,
  latency,
  mutedClass,
  percent,
  statusTone,
  toneColor,
  toneLabel,
  type StatusTone,
} from "./nginxUi";

const statusText = new Map([
  [200, "OK"],
  [201, "Created"],
  [204, "No Content"],
  [206, "Partial Content"],
  [301, "Moved Permanently"],
  [302, "Found"],
  [304, "Not Modified"],
  [307, "Temporary Redirect"],
  [308, "Permanent Redirect"],
  [400, "Bad Request"],
  [401, "Unauthorized"],
  [403, "Forbidden"],
  [404, "Not Found"],
  [405, "Method Not Allowed"],
  [408, "Request Timeout"],
  [409, "Conflict"],
  [413, "Payload Too Large"],
  [414, "URI Too Long"],
  [415, "Unsupported Media Type"],
  [422, "Unprocessable Content"],
  [429, "Too Many Requests"],
  [444, "No Response (nginx)"],
  [494, "Header Too Large (nginx)"],
  [495, "SSL Cert Error (nginx)"],
  [496, "No SSL Cert (nginx)"],
  [497, "HTTP to HTTPS (nginx)"],
  [499, "Client Closed (nginx)"],
  [500, "Internal Server Error"],
  [501, "Not Implemented"],
  [502, "Bad Gateway"],
  [503, "Service Unavailable"],
  [504, "Gateway Timeout"],
]);
const toneOrder: StatusTone[] = ["ok", "redirect", "client", "server", "other"];
const familyOf = {
  ok: "2xx",
  redirect: "3xx",
  client: "4xx",
  server: "5xx",
  other: "all",
} satisfies Record<StatusTone, StatusFamily>;

function bucketLatency(bucket: NginxTimeBucket, metric: NginxMetric) {
  return metric === "request" ? bucket.requestTime : bucket.upstreamTime;
}

/** Plot height of a single timeline chart. */
const PANEL_HEIGHT = 240;

function measuredCount(result: NginxResult, metric: NginxMetric): number {
  return metric === "request"
    ? result.summary.requestTime.count
    : result.summary.upstreamTime.count;
}

/** Timeline points for the chosen interval, with quiet periods filled in. */
function createTimeline(props: { result: NginxResult; metric: NginxMetric }) {
  const hourly = () => props.result.hourlyStats;
  const daily = () => props.result.dailyStats;
  const firstT = () => bucketTime(hourly()[0]?.label ?? "") ?? 0;
  const lastT = () => (bucketTime(hourly()[hourly().length - 1]?.label ?? "") ?? 0) + HOUR_MS;
  const canHourly = () => lastT() - firstT() <= MAX_HOURLY_SPAN;
  const [picked, setPicked] = createSignal<Granularity | null>(null);
  const granularity = (): Granularity =>
    !canHourly() ? "day" : (picked() ?? defaultGranularity(firstT(), lastT()));
  const data = createMemo(() => {
    const day = granularity() === "day";
    const metric = props.metric;
    const points: TimelinePoint[] = [];
    for (const bucket of day ? daily() : hourly()) {
      const t = bucketTime(bucket.label);
      if (t == null) continue;
      const time = bucketLatency(bucket, metric);
      points.push({
        t,
        ok: bucket.count - bucket.errorCount,
        client: bucket.errorCount - bucket.serverErrorCount,
        server: bucket.serverErrorCount,
        p50: time.p50Ms,
        p95: time.p95Ms,
        p99: time.p99Ms,
        bytes: bucket.bodyBytes,
      });
    }
    return fillGaps(points, day ? DAY_MS : HOUR_MS, (t) => ({
      t,
      ok: 0,
      client: 0,
      server: 0,
      p50: null,
      p95: null,
      p99: null,
      bytes: 0,
    }));
  });
  const toggle = () =>
    canHourly() && daily().length > 1 ? (
      <ChartTabs
        label="Interval"
        mode="nginx"
        value={granularity()}
        onChange={setPicked}
        options={[
          { value: "hour", label: "Hourly" },
          { value: "day", label: "Daily" },
        ]}
      />
    ) : undefined;
  return { data, granularity, multiDay: () => daily().length > 1, toggle };
}

export type NginxTimelineView = "requests" | "latency" | "bandwidth";

/** Whether the chosen timing (request or upstream) was logged at all. */
export function nginxHasLatency(result: NginxResult, metric: NginxMetric): boolean {
  return measuredCount(result, metric) > 0;
}

/**
 * Requests by status class, latency, or bandwidth over time: one chart at a time, never
 * stacked together. With `view` the caller's tabs pick it (the overview's side panel);
 * without, the card's own tab strip does (the Traffic view).
 */
export function NginxTimelineChart(props: {
  result: NginxResult;
  metric: NginxMetric;
  view?: NginxTimelineView;
  title?: JSX.Element;
}) {
  const c = chartColors;
  const { data, granularity, multiDay, toggle } = createTimeline(props);
  const [picked, setPicked] = createSignal<NginxTimelineView>("requests");
  const views = () => {
    const out: { value: NginxTimelineView; label: string }[] = [
      { value: "requests", label: "Requests" },
    ];
    if (nginxHasLatency(props.result, props.metric))
      out.push({ value: "latency", label: "Latency" });
    out.push({ value: "bandwidth", label: "Bandwidth" });
    return out;
  };
  const view = (): NginxTimelineView =>
    props.view ?? (views().some((v) => v.value === picked()) ? picked() : "requests");
  const panels = createMemo((): TimelinePanel[] => {
    const colors = c();
    const v = view();
    if (v === "requests")
      return [
        {
          id: "requests",
          label: "Requests",
          kind: "stack",
          height: PANEL_HEIGHT,
          format: formatNum,
          tick: formatCountAxisTick,
          totalLabel: "requests",
          series: [
            { key: "ok", label: "Below 400", color: colors.accent.nginx },
            { key: "client", label: "4xx", color: colors.warn },
            { key: "server", label: "5xx", color: colors.error },
          ],
        },
      ];
    if (v === "latency")
      return [
        {
          id: "latency",
          label: props.metric === "request" ? "Request time" : "Upstream time",
          kind: "lines",
          height: PANEL_HEIGHT,
          format: formatMs,
          tick: formatMsTick,
          scale: "log",
          series: [
            { key: "p50", label: "p50", color: colors.muted },
            { key: "p95", label: "p95", color: colors.accent.nginx },
            { key: "p99", label: "p99", color: colors.warn, dashed: true },
          ],
        },
      ];
    return [
      {
        id: "bandwidth",
        label: "Bandwidth",
        kind: "area",
        height: PANEL_HEIGHT,
        format: formatBytes,
        tick: formatBytesAxisTick,
        axisUnit: bytesAxisUnit,
        series: [{ key: "bytes", label: "Body bytes", color: colors.accent.nginx }],
      },
    ];
  });
  return (
    <ChartCard
      testId="nginx-timeline"
      title={
        props.title ?? (
          <ChartTabs
            label="Timeline"
            mode="nginx"
            value={view()}
            onChange={setPicked}
            options={views()}
          />
        )
      }
      meta={granularity() === "day" ? "per day" : "per hour"}
      controls={toggle()}
    >
      <Show
        when={data().length > 0}
        fallback={<ChartEmpty height={240}>No requests match these filters.</ChartEmpty>}
      >
        <SyncedTimeline
          data={data()}
          granularity={granularity()}
          multiDay={multiDay()}
          panels={panels()}
        />
      </Show>
    </ChartCard>
  );
}

export function NginxLatencyDistribution(props: { result: NginxResult; metric: NginxMetric }) {
  const c = chartColors;
  const s = () => props.result.summary;
  const time = () => (props.metric === "request" ? s().requestTime : s().upstreamTime);
  return (
    <ChartCard
      testId="nginx-latency-distribution"
      title="Latency distribution"
      meta={`${formatNum(time().count)} timed · ${props.metric === "request" ? "request time" : "upstream time"}`}
    >
      <LatencyHistogram
        bins={props.metric === "request" ? s().requestBins : s().upstreamBins}
        color={c().accent.nginx}
        unit="timed requests"
        height={220}
        markers={[
          { label: "p50", ms: time().p50Ms },
          { label: "p95", ms: time().p95Ms },
          { label: "p99", ms: time().p99Ms },
        ]}
      />
    </ChartCard>
  );
}

type HeatBy = "count" | "errors" | "p95";

/** Day × hour of day from the hourly buckets; worth showing from three days up. */
function NginxHeatmap(props: { result: NginxResult; metric: NginxMetric }) {
  const c = chartColors;
  const [by, setBy] = createSignal<HeatBy>("count");
  const measured = () => measuredCount(props.result, props.metric) > 0;
  const view = (): HeatBy => (by() === "p95" && !measured() ? "count" : by());
  const byDate = createMemo(() => {
    const map = new Map<string, (NginxTimeBucket | null)[]>();
    for (const bucket of props.result.hourlyStats) {
      const date = bucket.label.slice(0, 10);
      const hour = Number(bucket.label.slice(11, 13));
      let cells = map.get(date);
      if (!cells) map.set(date, (cells = Array.from({ length: 24 }, () => null)));
      if (hour >= 0 && hour < 24) cells[hour] = bucket;
    }
    return map;
  });
  const rows = createMemo((): HeatmapRow[] => {
    const shade = view();
    const metric = props.metric;
    return [...byDate().entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, cells]) => ({
        key: date,
        label: formatWeekdayDay(bucketTime(date) ?? 0),
        cells: cells.map((b) =>
          !b || b.count === 0
            ? null
            : shade === "count"
              ? b.count
              : shade === "errors"
                ? b.errorCount / b.count
                : bucketLatency(b, metric).p95Ms,
        ),
      }));
  });
  return (
    <Show when={rows().length >= 3}>
      <ChartCard
        testId="nginx-heatmap"
        title="Day × hour"
        controls={
          <ChartTabs
            label="Shade cells by"
            mode="nginx"
            value={view()}
            onChange={setBy}
            options={[
              { value: "count", label: "Requests" },
              { value: "errors", label: "Error rate" },
              ...(measured() ? [{ value: "p95" as const, label: "p95" }] : []),
            ]}
          />
        }
      >
        <Heatmap
          rows={rows()}
          color={view() === "errors" ? c().error : c().accent.nginx}
          format={
            view() === "count"
              ? formatNum
              : view() === "errors"
                ? (v: number) => share(v, 1)
                : formatMs
          }
          details={(row, hour) => {
            const b = byDate().get(row.key)?.[hour] ?? null;
            const time = b ? bucketLatency(b, props.metric) : null;
            return {
              title: `${row.label} · ${String(hour).padStart(2, "0")}:00`,
              rows: b
                ? [
                    { name: "requests", value: formatNum(b.count) },
                    {
                      name: "4xx + 5xx",
                      value: `${formatNum(b.errorCount)} (${share(b.errorCount, b.count)})`,
                    },
                    ...(time?.p95Ms != null ? [{ name: "p95", value: formatMs(time.p95Ms) }] : []),
                  ]
                : [{ name: "requests", value: "0" }],
            };
          }}
        />
      </ChartCard>
    </Show>
  );
}

/** HTTP status mix; clicking a family applies it as the status filter. */
export function NginxStatusCard(props: { result: NginxResult }) {
  const [showAll, setShowAll] = createSignal(false);
  const total = () => props.result.summary.count;
  const families = createMemo(() => {
    const sums = new Map<StatusTone, number>();
    for (const row of props.result.statusCounts) {
      const tone = statusTone(row.status);
      sums.set(tone, (sums.get(tone) ?? 0) + row.count);
    }
    return toneOrder.flatMap((tone) => {
      const count = sums.get(tone);
      return count ? [{ tone, count }] : [];
    });
  });
  const codes = createMemo(() => [...props.result.statusCounts].sort((a, b) => b.count - a.count));
  return (
    <ChartCard testId="nginx-status-card" title="Status codes">
      <div class="px-1.5 pt-1">
        <div class="flex h-2 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
          <For each={families()}>
            {(f) => (
              <span
                title={`${toneLabel[f.tone]}: ${formatNum(f.count)}`}
                style={{
                  width: `${(f.count * 100) / Math.max(1, total())}%`,
                  background: toneColor[f.tone],
                }}
              />
            )}
          </For>
        </div>
        <div class="mt-2.5 grid grid-cols-2 gap-1.5">
          <For each={families()}>
            {(f) => {
              const family = familyOf[f.tone];
              const active = () => nginxState.filters.statusFamily === family && family !== "all";
              return (
                <button
                  type="button"
                  disabled={nginxState.isParsing || family === "all"}
                  aria-pressed={ariaBool(active())}
                  onClick={() =>
                    updateNginxFilters({ statusFamily: active() ? "all" : family, statusCode: 0 })
                  }
                  class={cn(
                    "flex items-center gap-2 rounded-md px-2 py-1 text-left text-[11px] ring-1 ring-transparent hover:bg-slate-50 dark:hover:bg-slate-800",
                    active() &&
                      "bg-violet-50 ring-violet-200 dark:bg-violet-950/40 dark:ring-violet-800",
                  )}
                >
                  <span
                    class="size-2 shrink-0 rounded-full"
                    style={{ background: toneColor[f.tone] }}
                  />
                  <span class="min-w-0 flex-1 truncate text-slate-600 dark:text-slate-300">
                    {toneLabel[f.tone]}
                  </span>
                  <span class="font-semibold tabular-nums text-slate-800 dark:text-slate-100">
                    {percent(f.count, total())}
                  </span>
                </button>
              );
            }}
          </For>
        </div>
        <ul class="mt-2.5 flex flex-col divide-y divide-slate-100 border-t border-slate-100 text-xs dark:divide-slate-800 dark:border-slate-800">
          <For each={showAll() ? codes() : codes().slice(0, 8)}>
            {(row) => {
              const active = () => nginxState.filters.statusCode === row.status;
              return (
                <li>
                  <button
                    type="button"
                    disabled={nginxState.isParsing}
                    aria-pressed={ariaBool(active())}
                    title={active() ? "Clear status filter" : `Show only ${row.status} responses`}
                    onClick={() => filterNginxStatusCode(active() ? 0 : row.status)}
                    class={cn(
                      "flex w-full items-center gap-2 rounded px-1 py-1 tabular-nums hover:bg-slate-50 dark:hover:bg-slate-800",
                      active() && "bg-violet-50 dark:bg-violet-950/40",
                    )}
                  >
                    <span
                      class="w-9 rounded py-0.5 text-center text-[10px] font-semibold text-white"
                      style={{ background: toneColor[statusTone(row.status)] }}
                    >
                      {row.status}
                    </span>
                    <span class="min-w-0 flex-1 truncate text-left text-[11px] text-slate-500 dark:text-slate-400">
                      {statusText.get(row.status) ?? ""}
                    </span>
                    <span class="text-right text-slate-700 dark:text-slate-200">
                      {formatNum(row.count)}
                    </span>
                    <span class="w-12 text-right text-[11px] text-slate-500">
                      {percent(row.count, total())}
                    </span>
                  </button>
                </li>
              );
            }}
          </For>
        </ul>
        <Show when={codes().length > 8}>
          <button
            type="button"
            onClick={() => setShowAll(!showAll())}
            class={cn(mutedClass, "mt-1 font-medium text-violet-700 dark:text-violet-300")}
          >
            {showAll() ? "Show fewer codes" : `Show all ${codes().length} codes`}
          </button>
        </Show>
      </div>
    </ChartCard>
  );
}

function Highlight(props: { label: string; value: string; detail: string }) {
  return (
    <div class="min-w-0 bg-white px-3 py-2 dark:bg-slate-900">
      <div class="text-xs font-medium text-slate-500 dark:text-slate-400">{props.label}</div>
      <div class="mt-0.5 flex min-w-0 items-baseline gap-2">
        <span class="shrink-0 font-mono-data text-sm font-semibold text-slate-900 dark:text-slate-100">
          {props.value}
        </span>
        <span class="truncate text-[10px] text-slate-500 dark:text-slate-400">{props.detail}</span>
      </div>
    </div>
  );
}

export function NginxTrafficView(props: { result: NginxResult; metric: NginxMetric }) {
  const highlights = createMemo(() => {
    const metric = props.metric;
    let busiest: NginxTimeBucket | null = null;
    let slowest: NginxTimeBucket | null = null;
    let worstErrors: NginxTimeBucket | null = null;
    for (const bucket of props.result.hourlyStats) {
      if (!busiest || bucket.count > busiest.count) busiest = bucket;
      const p95 = bucketLatency(bucket, metric).p95Ms;
      if (p95 != null && (!slowest || p95 > (bucketLatency(slowest, metric).p95Ms ?? -1)))
        slowest = bucket;
      if (
        bucket.count > 0 &&
        (!worstErrors ||
          bucket.errorCount / bucket.count > worstErrors.errorCount / worstErrors.count)
      )
        worstErrors = bucket;
    }
    return { busiest, slowest, worstErrors };
  });
  const measured = () => measuredCount(props.result, props.metric) > 0;
  const profiled = () =>
    props.result.summary.requestTime.count > 0 || props.result.summary.upstreamTime.count > 0;
  return (
    <Show
      when={props.result.summary.count > 0}
      fallback={
        <ChartCard title="Traffic">
          <ChartEmpty height={160}>No requests match these filters.</ChartEmpty>
        </ChartCard>
      }
    >
      <div class="flex flex-col gap-3">
        <div
          class={cn(
            "grid gap-px overflow-hidden rounded-lg border border-slate-200 bg-slate-200 dark:border-slate-800 dark:bg-slate-800",
            highlights().slowest ? "sm:grid-cols-3" : "sm:grid-cols-2",
          )}
        >
          <Show when={highlights().busiest}>
            {(busiest) => (
              <Highlight
                label="Busiest hour"
                value={busiest().label}
                detail={`${formatNum(busiest().count)} requests · ${formatBytes(busiest().bodyBytes)}`}
              />
            )}
          </Show>
          <Show when={highlights().slowest}>
            {(slowest) => (
              <Highlight
                label="Slowest hour (p95)"
                value={slowest().label}
                detail={`p95 ${latency(bucketLatency(slowest(), props.metric).p95Ms)} · avg ${latency(bucketLatency(slowest(), props.metric).avgMs)}`}
              />
            )}
          </Show>
          <Show when={highlights().worstErrors}>
            {(worst) => (
              <Highlight
                label="Highest error rate"
                value={worst().label}
                detail={`${percent(worst().errorCount, worst().count)} · ${formatNum(worst().errorCount)} of ${formatNum(worst().count)}`}
              />
            )}
          </Show>
        </div>
        <div class="grid items-start gap-3 xl:grid-cols-3">
          <div class="min-w-0 xl:col-span-2">
            <NginxTimelineChart result={props.result} metric={props.metric} />
          </div>
          <NginxStatusCard result={props.result} />
        </div>
        <Show when={measured() || profiled()}>
          <div class={cn("grid items-start gap-3", measured() && profiled() && "lg:grid-cols-2")}>
            <Show when={measured()}>
              <NginxLatencyDistribution result={props.result} metric={props.metric} />
            </Show>
            <Show when={profiled()}>
              <NginxLatencyProfile result={props.result} />
            </Show>
          </div>
        </Show>
        <NginxHeatmap result={props.result} metric={props.metric} />
      </div>
    </Show>
  );
}
