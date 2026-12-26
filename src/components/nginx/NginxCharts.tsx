import {
  formatShare,
  decimal,
  formatBytes,
  formatCountAxisTick,
  formatMs,
  formatMsTick,
  formatNum,
} from "../../preferences/numbers";
import { createMemo, createSignal, For, Show, untrack, type Signal } from "solid-js";
import { formatLatency } from "../../nginx/describe";
import type { NginxMetric, NginxResult, NginxTimeBucket } from "../../nginx/types";
import { nginxState } from "../../store/nginxStore";
import { cn } from "../../utils/cn";
import { formatHour, formatWeekdayDay } from "../../preferences/dates";
import { Heatmap, type HeatmapRow } from "../charts/Heatmap";
import { LatencyHistogram } from "../charts/Histogram";
import { ChartCard, ChartEmpty, chartColors, ChartTabs } from "../charts/kit";
import { SyncedTimeline, type TimelinePanel, type TimelinePoint } from "../charts/SyncedTimeline";
import {
  DAY_MS,
  defaultGranularity,
  fillGaps,
  HOUR_MS,
  MAX_HOURLY_SPAN,
} from "../../preferences/timeBuckets";
import { BreakdownList } from "../ui/Inspector";
import { ghostButtonClass } from "../ui/primitives";
import { KIND_THEME } from "../ui/theme";
import { StatusTag } from "./NginxTags";
import { chosenTime } from "./tables";

const MINUTE_MS = 60_000;
const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];

/** The power of 1024 a bytes axis is laid out in: the largest one not above `max`. */
function bytesAxisUnit(max: number): number {
  let unit = 1;
  while (max >= unit * 1024 && unit < 1024 ** 4) unit *= 1024;
  return unit;
}

/** Bytes axis tick in the axis's one unit: "0", "1 MB", "1.5 MB", "2 MB". */
function bytesTick(bytes: number, _top: number, unit: number): string {
  if (bytes === 0) return "0";
  const name = BYTE_UNITS[Math.round(Math.log(unit) / Math.log(1024))] ?? "B";
  return `${decimal(Number((bytes / unit).toFixed(2)))} ${name}`;
}

export const metricName = (metric: NginxMetric) =>
  metric === "request" ? "Request time" : "Upstream time";

const emptyPoint = (t: number): TimelinePoint => ({
  t,
  ok: 0,
  client: 0,
  server: 0,
  p50: null,
  p95: null,
  p99: null,
  bytes: 0,
});

function toPoint(bucket: NginxTimeBucket): TimelinePoint {
  const time = chosenTime(bucket);
  return {
    t: bucket.t,
    ok: bucket.count - bucket.errorCount,
    client: bucket.errorCount - bucket.serverErrorCount,
    server: bucket.serverErrorCount,
    p50: time.p50Ms,
    p95: time.p95Ms,
    p99: time.p99Ms,
    bytes: bucket.bodyBytes,
  };
}

export type TimelineMetric = "requests" | "latency" | "bandwidth" | "server" | "client";
type Interval = "fine" | "hour" | "day";

const METRIC_LABELS = {
  requests: "Requests",
  latency: "Latency",
  bandwidth: "Data",
  server: "5xx",
  client: "4xx",
} satisfies Record<TimelineMetric, string>;

/** The title of a chart that shows only this. */
const TITLES = {
  requests: "Requests",
  latency: "Latency",
  bandwidth: "Data sent",
  server: "Server errors",
  client: "Client errors",
} satisfies Record<TimelineMetric, string>;

/**
 * One measure over the log's whole time span, picked by tabs when there are several. A drawer passes its own
 * buckets and keeps the dashboard's time axis.
 */
export function NginxTimeline(props: {
  buckets: Pick<NginxResult, "fineStats" | "hourlyStats" | "dailyStats">;
  metrics: TimelineMetric[];
  height?: number | undefined;
  testId?: string;
  class?: string;
  /** The picked interval, where several charts share it. */
  interval?: Signal<Interval | null>;
}) {
  const c = chartColors;
  const height = () => props.height ?? 240;
  const fineMs = () => (nginxState.result?.fineMinutes ?? 0) * MINUTE_MS;
  const span = () => {
    const hours = nginxState.result?.hourlyStats ?? [];
    return { from: hours[0]?.t ?? 0, to: (hours[hours.length - 1]?.t ?? 0) + HOUR_MS };
  };
  const days = () => nginxState.result?.dailyStats.length ?? 0;
  const intervals = createMemo(() => {
    const out: { value: Interval; label: string }[] = [];
    if (fineMs() > 0) out.push({ value: "fine", label: `${fineMs() / MINUTE_MS} min` });
    if (span().to - span().from <= MAX_HOURLY_SPAN) out.push({ value: "hour", label: "Hourly" });
    if (days() > 1) out.push({ value: "day", label: "Daily" });
    return out;
  });
  const [picked, setPicked] = untrack(() => props.interval) ?? createSignal<Interval | null>(null);
  const interval = (): Interval => {
    const wanted = picked();
    if (wanted && intervals().some(({ value }) => value === wanted)) return wanted;
    return fineMs() > 0 ? "fine" : defaultGranularity(span().from, span().to);
  };
  const step = () => ({ fine: fineMs(), hour: HOUR_MS, day: DAY_MS })[interval()];
  const data = createMemo(() => {
    const key = ({ fine: "fineStats", hour: "hourlyStats", day: "dailyStats" } as const)[
      interval()
    ];
    const points = props.buckets[key].map(toPoint);
    // The dashboard's first and last bucket, so a drawer's chart spans the same time.
    const all = nginxState.result?.[key] ?? [];
    const from = all[0]?.t ?? 0;
    const to = all[all.length - 1]?.t ?? 0;
    if (points.length > 0 && points[0]!.t > from) points.unshift(emptyPoint(from));
    if (points.length > 0 && points[points.length - 1]!.t < to) points.push(emptyPoint(to));
    return fillGaps(points, step(), emptyPoint);
  });

  const [pickedMetric, setMetric] = createSignal<TimelineMetric | null>(null);
  const metric = () => {
    const wanted = pickedMetric();
    return wanted && props.metrics.includes(wanted) ? wanted : props.metrics[0]!;
  };
  /** Under its own title, a chart's legend starts with what the title leaves open. */
  const legend = () => {
    if (props.metrics.length > 1) return {};
    if (metric() === "requests") return { legend: "Total" };
    if (metric() !== "bandwidth") return {};
    return {
      legend: { fine: `Per ${fineMs() / MINUTE_MS} min`, hour: "Per hour", day: "Per day" }[
        interval()
      ],
    };
  };
  const panels = createMemo((): TimelinePanel[] => {
    const colors = c();
    const base = {
      id: metric(),
      label: METRIC_LABELS[metric()],
      height: height(),
      ...legend(),
    };
    const counts = {
      ...base,
      kind: "stack" as const,
      format: formatNum,
      tick: formatCountAxisTick,
    };
    switch (metric()) {
      case "requests":
        return [
          {
            ...counts,
            totalLabel: "requests",
            series: [
              { key: "ok", label: "Below 400", color: colors.accent.nginx },
              { key: "client", label: "4xx", color: colors.warn },
              { key: "server", label: "5xx", color: colors.error },
            ],
          },
        ];
      case "server":
        return [
          {
            ...counts,
            totalLabel: "responses",
            series: [{ key: "server", label: "5xx", color: colors.error }],
          },
        ];
      case "client":
        return [
          {
            ...counts,
            totalLabel: "responses",
            series: [{ key: "client", label: "4xx", color: colors.warn }],
          },
        ];
      case "latency":
        return [
          {
            ...base,
            label: metricName(nginxState.filters.metric),
            kind: "lines",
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
      case "bandwidth":
        return [
          {
            ...base,
            label: "Data sent",
            kind: "area",
            format: formatBytes,
            tick: bytesTick,
            axisUnit: bytesAxisUnit,
            series: [{ key: "bytes", label: "Sent", color: colors.accent.nginx }],
          },
        ];
    }
  });
  return (
    <ChartCard
      testId={props.testId}
      class={cn("shrink-0", props.class)}
      title={
        props.metrics.length > 1 ? (
          <ChartTabs
            label="Timeline"
            kind="nginx"
            value={metric()}
            onChange={setMetric}
            options={props.metrics.map((value) => ({ value, label: METRIC_LABELS[value] }))}
          />
        ) : (
          TITLES[metric()]
        )
      }
      controls={
        intervals().length > 1 ? (
          <ChartTabs
            label="Interval"
            kind="nginx"
            value={interval()}
            onChange={setPicked}
            options={intervals()}
          />
        ) : undefined
      }
    >
      <Show
        when={data().length > 0}
        fallback={<ChartEmpty height={height() + 20}>No requests match these filters.</ChartEmpty>}
      >
        <SyncedTimeline
          data={data()}
          granularity={interval() === "day" ? "day" : "hour"}
          step={step()}
          multiDay={days() > 1}
          panels={panels()}
        />
      </Show>
    </ChartCard>
  );
}

/** A chart for each measure, all on the same interval. */
export function NginxTimelines(props: {
  buckets: NginxResult;
  metrics: TimelineMetric[];
  height?: number;
}) {
  const interval = createSignal<Interval | null>(null);
  return (
    <For each={props.metrics}>
      {(metric) => (
        <NginxTimeline
          testId={`nginx-timeline-${metric}`}
          buckets={props.buckets}
          metrics={[metric]}
          height={props.height}
          interval={interval}
        />
      )}
    </For>
  );
}

const STATUS_BAR = new Map([
  [2, "bg-emerald-500/80"],
  [3, "bg-sky-500/80"],
  [4, "bg-amber-500/80"],
  [5, "bg-rose-500/80"],
]);
const STATUS_ROWS = 7;

/** Status codes as ranked rows that open their requests. */
export function StatusList(props: {
  counts: readonly { status: number; count: number }[];
  onSelect: (status: number) => void;
  limit?: number | undefined;
}) {
  const [all, setAll] = createSignal(false);
  const limit = () => props.limit ?? STATUS_ROWS;
  const ranked = createMemo(() => [...props.counts].sort((a, b) => b.count - a.count));
  const total = () => props.counts.reduce((sum, row) => sum + row.count, 0);
  return (
    <>
      <BreakdownList
        barClass="bg-slate-400"
        onSelect={(key) => props.onSelect(Number(key))}
        rows={(all() ? ranked() : ranked().slice(0, limit())).map(({ status, count }) => ({
          key: String(status),
          label: <StatusTag status={status} withText />,
          share: count / Math.max(1, total()),
          detail: formatNum(count),
          value: formatShare(count, total()),
          barClass: STATUS_BAR.get(Math.floor(status / 100)),
        }))}
      />
      <Show when={ranked().length > limit()}>
        <button
          type="button"
          onClick={() => setAll((on) => !on)}
          class={cn(ghostButtonClass, "mx-2 mb-2 h-7 px-1.5 text-xs", KIND_THEME.nginx.text)}
        >
          {all() ? "Show fewer" : `Show all ${ranked().length}`}
        </button>
      </Show>
    </>
  );
}

/** How the timed requests of a report spread over the durations of the chosen metric. */
export function NginxHistogram(props: { summary: NginxResult["summary"]; height: number }) {
  const c = chartColors;
  const time = () => chosenTime(props.summary);
  return (
    <LatencyHistogram
      bins={
        nginxState.filters.metric === "request"
          ? props.summary.requestBins
          : props.summary.upstreamBins
      }
      color={c().accent.nginx}
      unit="timed requests"
      height={props.height}
      markers={[
        { label: "p50", ms: time().p50Ms },
        { label: "p95", ms: time().p95Ms },
        { label: "p99", ms: time().p99Ms },
      ]}
    />
  );
}

export function LatencyDistribution(props: { summary: NginxResult["summary"]; height?: number }) {
  return (
    <ChartCard
      testId="nginx-latency-distribution"
      title={metricName(nginxState.filters.metric)}
      meta={`${formatNum(chosenTime(props.summary).count)} timed requests`}
    >
      <NginxHistogram summary={props.summary} height={props.height ?? 232} />
    </ChartCard>
  );
}

const PERCENTILES = [
  ["p50", "p50Ms"],
  ["p90", "p90Ms"],
  ["p95", "p95Ms"],
  ["p99", "p99Ms"],
  ["Max", "maxMs"],
  ["Average", "avgMs"],
] as const;

/** The whole request beside the upstream's part of it, percentile by percentile. */
export function TimingTable(props: { summary: NginxResult["summary"] }) {
  const columns = () =>
    [
      { label: "Request", time: props.summary.requestTime, bar: "bg-violet-500" },
      { label: "Upstream", time: props.summary.upstreamTime, bar: "bg-sky-500" },
    ].filter(({ time }) => time.count > 0);
  // The maximum is usually far out and would flatten every other bar.
  const scale = () => Math.max(1, ...columns().map(({ time }) => time.p99Ms ?? 0));
  const grid = () => ({
    "grid-template-columns": `4.5rem repeat(${columns().length}, minmax(0, 1fr))`,
  });
  return (
    <ChartCard title="Percentiles">
      <div class="px-1.5 text-[13px] tabular-nums">
        <div
          style={grid()}
          class="grid gap-x-5 py-1.5 text-xs font-medium text-slate-500 dark:text-slate-400"
        >
          <span />
          <For each={columns()} keyed={false}>
            {(column) => (
              <span class="flex items-baseline justify-between gap-2">
                <span class="flex items-center gap-1.5">
                  <span class={cn("size-2 rounded-sm", column().bar)} aria-hidden="true" />
                  {column().label}
                </span>
                <span class="font-normal">
                  {formatShare(column().time.count, props.summary.count)} timed
                </span>
              </span>
            )}
          </For>
        </div>
        <For each={PERCENTILES}>
          {([label, field]) => (
            <div
              style={grid()}
              class="grid items-center gap-x-5 border-t border-slate-100 py-[7px] dark:border-slate-800"
            >
              <span class="text-slate-500 dark:text-slate-400">{label}</span>
              <For each={columns()} keyed={false}>
                {(column) => (
                  <span class="flex items-center gap-3">
                    <span class="w-16 shrink-0 font-mono-data text-[12px] font-medium text-slate-900 dark:text-slate-100">
                      {formatLatency(column().time[field])}
                    </span>
                    <span class="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                      <span
                        class={cn("block h-full rounded-full", column().bar)}
                        style={{
                          width: `${Math.min(100, ((column().time[field] ?? 0) * 100) / scale())}%`,
                        }}
                      />
                    </span>
                  </span>
                )}
              </For>
            </div>
          )}
        </For>
      </div>
    </ChartCard>
  );
}

type HeatBy = "count" | "errors" | "p95";

/** Day × hour of day from the hourly buckets. */
export function NginxHeatmap(props: { result: NginxResult; timed: boolean }) {
  const c = chartColors;
  const [by, setBy] = createSignal<HeatBy>("count");
  const view = (): HeatBy => (by() === "p95" && !props.timed ? "count" : by());
  const byDay = createMemo(() => {
    const days = new Map<number, (NginxTimeBucket | null)[]>();
    for (const bucket of props.result.hourlyStats) {
      const day = Math.floor(bucket.t / DAY_MS) * DAY_MS;
      let cells = days.get(day);
      if (!cells) days.set(day, (cells = Array.from({ length: 24 }, () => null)));
      cells[(bucket.t - day) / HOUR_MS] = bucket;
    }
    return days;
  });
  const shade = (bucket: NginxTimeBucket) => {
    if (view() === "count") return bucket.count;
    return view() === "errors" ? bucket.errorCount / bucket.count : chosenTime(bucket).p95Ms;
  };
  const rows = createMemo((): HeatmapRow[] =>
    [...byDay()].map(([day, cells]) => ({
      key: String(day),
      label: formatWeekdayDay(day),
      cells: cells.map((bucket) => (bucket && bucket.count > 0 ? shade(bucket) : null)),
    })),
  );
  const format = (value: number) => {
    if (view() === "count") return formatNum(value);
    return view() === "errors" ? formatShare(value, 1) : formatMs(value);
  };
  return (
    <ChartCard
      testId="nginx-heatmap"
      title="Day × hour"
      controls={
        <ChartTabs
          label="Shade cells by"
          kind="nginx"
          value={view()}
          onChange={setBy}
          options={[
            { value: "count", label: "Requests" },
            { value: "errors", label: "Error rate" },
            ...(props.timed ? [{ value: "p95" as const, label: "p95" }] : []),
          ]}
        />
      }
    >
      <Heatmap
        rows={rows()}
        color={view() === "errors" ? c().error : c().accent.nginx}
        format={format}
        details={(row, hour) => {
          const bucket = byDay().get(Number(row.key))?.[hour];
          const p95 = bucket ? chosenTime(bucket).p95Ms : null;
          return {
            title: `${row.label} · ${formatHour(hour * HOUR_MS)}`,
            rows: bucket
              ? [
                  { name: "requests", value: formatNum(bucket.count) },
                  {
                    name: "4xx and 5xx",
                    value: `${formatNum(bucket.errorCount)} (${formatShare(bucket.errorCount, bucket.count)})`,
                  },
                  ...(p95 != null ? [{ name: "p95", value: formatMs(p95) }] : []),
                ]
              : [{ name: "requests", value: "0" }],
          };
        }}
      />
    </ChartCard>
  );
}
