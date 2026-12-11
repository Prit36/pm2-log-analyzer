import { createMemo, createRoot, createSignal, flush, Match, Show, Switch } from "solid-js";
import type { JSX } from "@solidjs/web";
import type { AggregatedEndpoint, DaySummary, HourlyBucket } from "../parser";
import { EMPTY_DAILY, EMPTY_HOURLY, analysisState } from "../store/analysisStore";
import {
  formatCountAxisTick,
  formatDuration,
  formatMs,
  formatMsTick,
  formatNum,
} from "../utils/format";
import { LATENCY_BIN_COUNT } from "../utils/latencyBins";
import { cn } from "../utils/cn";
import { filteredApi, MethodBadge } from "./ApiTable";
import { ChartCard, ChartEmpty, ChartTabs, chartColors, share } from "./charts/kit";
import { Heatmap, type HeatmapRow } from "./charts/Heatmap";
import { LatencyHistogram } from "./charts/Histogram";
import { RankedBars, type RankedItem } from "./charts/RankedBars";
import { SyncedTimeline, type TimelinePoint } from "./charts/SyncedTimeline";
import {
  bucketTime,
  DAY_MS,
  defaultGranularity,
  fillGaps,
  formatWeekdayDay,
  HOUR_MS,
  MAX_HOURLY_SPAN,
  type Granularity,
} from "./charts/time";

const TOP_COUNT = 10;

/** Dated days in view (all, or the one picked in the filter bar). */
export const pm2Days = createRoot(() =>
  createMemo(() => {
    const daily = analysisState.result?.dailyStats ?? EMPTY_DAILY;
    const dateFilter = analysisState.filters.dateFilter;
    return daily.filter(
      (d) => (dateFilter === "all" || d.date === dateFilter) && bucketTime(d.date) != null,
    );
  }),
);

function point(t: number, count: number, errors: number, avg: number, p95: number, p99: number) {
  const timed = count > 0;
  return {
    t,
    ok: count - errors,
    errors,
    avg: timed ? avg : null,
    p95: timed ? p95 : null,
    p99: timed ? p99 : null,
  } satisfies TimelinePoint;
}

const emptyPoint = (t: number) => point(t, 0, 0, 0, 0, 0);

/**
 * Points for dated `days` per day or per hour, with quiet periods filled in. With `range`,
 * the points also run out to its ends, so a series can share another series' time axis.
 */
function timelinePoints(
  days: readonly DaySummary[],
  granularity: Granularity,
  range?: { from: number; to: number },
): TimelinePoint[] {
  const points: TimelinePoint[] = [];
  for (const d of days) {
    const dayT = bucketTime(d.date)!;
    if (granularity === "day") {
      points.push(point(dayT, d.count, d.errorCount, d.avgMs, d.p95Ms, d.p99Ms));
      continue;
    }
    for (const h of d.hourlyStats) {
      if (h.count > 0)
        points.push(
          point(dayT + h.hour * HOUR_MS, h.count, h.errorCount, h.avgMs, h.p95Ms, h.p99Ms),
        );
    }
  }
  if (range) {
    if (points.length === 0 || points[0]!.t > range.from) points.unshift(emptyPoint(range.from));
    if (points[points.length - 1]!.t < range.to) points.push(emptyPoint(range.to));
  }
  return fillGaps(points, granularity === "day" ? DAY_MS : HOUR_MS, emptyPoint);
}

/** Plot height of the requests / latency timelines. */
const PANEL_HEIGHT = 240;

/** Requests (successful vs ≥ 400) or latency, over the log's own time span. */
export function Pm2TrafficChart(props: {
  metric: "requests" | "latency";
  class?: string;
  title?: JSX.Element;
}) {
  return (
    <Pm2Timeline
      metric={props.metric}
      days={pm2Days()}
      hourly={analysisState.result?.hourlyStats ?? EMPTY_HOURLY}
      class={props.class}
      title={props.title ?? "Traffic over time"}
      testId={`pm2-${props.metric}-chart`}
    />
  );
}

/**
 * Requests or latency of `days` over time; logs without dates fall back to the `hourly`
 * hour-of-day profile. `span` (the dashboard's days) sets the time axis when the series
 * covers only part of it, such as one endpoint's requests.
 */
export function Pm2Timeline(props: {
  metric: "requests" | "latency";
  days: readonly DaySummary[];
  hourly: readonly HourlyBucket[];
  span?: readonly DaySummary[];
  height?: number;
  class?: string | undefined;
  title: JSX.Element;
  testId: string;
}) {
  const c = chartColors;
  const dated = createMemo(() => props.days.filter((d) => bucketTime(d.date) != null));
  const days = () => props.span ?? dated();
  const first = () => (days().length > 0 ? bucketTime(days()[0]!.date)! : 0);
  const last = () =>
    days().length > 0 ? bucketTime(days()[days().length - 1]!.date)! + DAY_MS : 0;
  const canHourly = () => last() - first() <= MAX_HOURLY_SPAN;
  const [picked, setPicked] = createSignal<Granularity | null>(null);
  const undated = () => days().length === 0;
  const granularity = (): Granularity =>
    undated() ? "hour" : !canHourly() ? "day" : (picked() ?? defaultGranularity(first(), last()));
  const height = () => props.height ?? PANEL_HEIGHT;

  const data = createMemo((): TimelinePoint[] => {
    if (undated()) {
      // No dated lines: fall back to the hour-of-day profile.
      return props.hourly.map((h) =>
        point(h.hour * HOUR_MS, h.count, h.errorCount, h.avgMs, h.p95Ms, h.p99Ms),
      );
    }
    const g = granularity();
    let range: { from: number; to: number } | undefined;
    if (props.span) {
      const axis = timelinePoints(props.span, g);
      if (axis.length > 0) range = { from: axis[0]!.t, to: axis[axis.length - 1]!.t };
    }
    return timelinePoints(dated(), g, range);
  });

  const hasData = () => data().some((p) => (p.ok ?? 0) + (p.errors ?? 0) > 0);
  // One chart per tab: requests and latency are never drawn together.
  const panels = createMemo(() => [
    props.metric === "requests"
      ? {
          id: "requests",
          label: "Requests",
          kind: "stack" as const,
          height: height(),
          format: formatNum,
          tick: formatCountAxisTick,
          totalLabel: "requests",
          series: [
            { key: "ok", label: "Below 400", color: c().accent.pm2 },
            { key: "errors", label: "Errors (≥ 400)", color: c().error },
          ],
        }
      : {
          id: "latency",
          label: "Latency",
          kind: "lines" as const,
          height: height(),
          format: formatMs,
          tick: formatMsTick,
          scale: "log" as const,
          series: [
            { key: "avg", label: "Avg", color: c().muted },
            { key: "p95", label: "p95", color: c().accent.pm2 },
            { key: "p99", label: "p99", color: c().warn, dashed: true },
          ],
        },
  ]);

  return (
    <ChartCard
      testId={props.testId}
      class={props.class}
      title={props.title}
      meta={undated() ? "by hour of day" : granularity() === "day" ? "per day" : "per hour"}
      controls={
        !undated() && canHourly() && days().length > 1 ? (
          <ChartTabs
            label="Interval"
            mode="pm2"
            value={granularity()}
            onChange={setPicked}
            options={[
              { value: "hour", label: "Hourly" },
              { value: "day", label: "Daily" },
            ]}
          />
        ) : undefined
      }
    >
      <Show
        when={hasData()}
        fallback={<ChartEmpty height={height() + 20}>No requests in this period.</ChartEmpty>}
      >
        <SyncedTimeline
          data={data()}
          granularity={granularity()}
          multiDay={days().length > 1}
          titleFor={
            undated()
              ? (t: number) => `${String(t / HOUR_MS).padStart(2, "0")}:00 (all days)`
              : undefined
          }
          panels={panels()}
        />
      </Show>
    </ChartCard>
  );
}

/** Requests per response-time bucket, summed over every endpoint matching the filters. */
export function Pm2LatencyDistribution(props: { class?: string; title?: JSX.Element }) {
  const c = chartColors;
  const bins = createMemo(() => {
    const sum = new Float64Array(LATENCY_BIN_COUNT);
    for (const row of filteredApi().all) {
      const b = row.latencyBins;
      for (let i = 0; i < LATENCY_BIN_COUNT; i++) sum[i]! += b[i] ?? 0;
    }
    return sum;
  });
  const total = () => {
    let total = 0;
    for (const count of bins()) total += count;
    return total;
  };
  return (
    <ChartCard
      testId="pm2-latency-distribution"
      class={props.class}
      title={props.title ?? "Response time distribution"}
      meta={`${formatNum(total())} requests`}
    >
      <LatencyHistogram bins={bins()} color={c().accent.pm2} unit="requests" height={232} />
    </ChartCard>
  );
}

type RankBy = "time" | "p95" | "errors";

/** The `k` rows with the largest positive `value`, largest first, ties in input order: the
 * same as filter + stable sort + slice, without sorting every endpoint. */
function topBy<T>(rows: readonly T[], k: number, value: (row: T) => number): T[] {
  const top: T[] = [];
  const values: number[] = [];
  for (const row of rows) {
    const v = value(row);
    if (!(v > 0) || (top.length === k && v <= values[k - 1]!)) continue;
    let i = top.length;
    while (i > 0 && values[i - 1]! < v) i--;
    top.splice(i, 0, row);
    values.splice(i, 0, v);
    if (top.length > k) {
      top.pop();
      values.pop();
    }
  }
  return top;
}

/** The endpoints that cost the most time, are slowest, or fail most; rows open the inspector. */
export function Pm2TopEndpoints(props: {
  onSelect: (key: string) => void;
  class?: string;
  title?: JSX.Element;
}) {
  const c = chartColors;
  const [by, setBy] = createSignal<RankBy>("time");
  const items = createMemo((): RankedItem[] => {
    const rows = filteredApi().all;
    const rank = by();
    let totalTime = 0;
    let totalErrors = 0;
    for (const r of rows) {
      totalTime += r.count * r.avgMs;
      totalErrors += r.errorCount;
    }
    const value = (r: AggregatedEndpoint) =>
      rank === "time" ? r.count * r.avgMs : rank === "p95" ? r.p95Ms : r.errorCount;
    return topBy(rows, TOP_COUNT, value).map((r) => ({
      key: r.key,
      title: `${r.method} ${r.path}`,
      value: value(r),
      label: (
        <>
          <MethodBadge method={r.method} />
          <span class="min-w-0 truncate font-mono-data text-[12px] text-slate-800 [direction:rtl] dark:text-slate-200">
            <bdi>{r.path}</bdi>
          </span>
        </>
      ),
      display:
        rank === "time"
          ? share(value(r), totalTime)
          : rank === "p95"
            ? formatMs(r.p95Ms)
            : formatNum(r.errorCount),
      detail:
        rank === "time"
          ? `${formatDuration(value(r))} · ${formatNum(r.count)} req`
          : rank === "p95"
            ? `p99 ${formatMs(r.p99Ms)} · ${formatNum(r.count)} req`
            : `${share(r.errorCount, r.count)} of ${formatNum(r.count)} · ${share(r.errorCount, totalErrors)} of errors`,
    }));
  });

  return (
    <ChartCard
      testId="pm2-top-endpoints"
      class={props.class}
      title={props.title ?? "Top endpoints"}
      controls={
        <ChartTabs
          label="Rank endpoints by"
          mode="pm2"
          value={by()}
          onChange={setBy}
          options={[
            { value: "time", label: "Time spent", title: "Share of total response time" },
            { value: "p95", label: "p95", title: "Slowest by 95th percentile" },
            { value: "errors", label: "Errors", title: "Most responses ≥ 400" },
          ]}
        />
      }
    >
      <Show
        when={items().length > 0}
        fallback={
          <ChartEmpty height={200}>
            {by() === "errors" ? "No error responses." : "No requests match the filters."}
          </ChartEmpty>
        }
      >
        <RankedBars
          height={232}
          items={items()}
          color={by() === "errors" ? c().error : c().accent.pm2}
          onSelect={props.onSelect}
        />
      </Show>
    </ChartCard>
  );
}

type HeatBy = "count" | "errors" | "p95";

/** Day × hour of day; only shown when the log spans more than one day. */
export function Pm2Heatmap(props: { class?: string; title?: JSX.Element }) {
  const c = chartColors;
  const days = pm2Days;
  const [by, setBy] = createSignal<HeatBy>("count");
  const rows = createMemo((): HeatmapRow[] => {
    const shade = by();
    return days().map((d) => {
      const cells: (number | null)[] = Array.from({ length: 24 }, () => null);
      for (const h of d.hourlyStats) {
        if (h.count === 0) continue;
        cells[h.hour] =
          shade === "count" ? h.count : shade === "errors" ? h.errorCount / h.count : h.p95Ms;
      }
      return { key: d.date, label: formatWeekdayDay(bucketTime(d.date)!), cells };
    });
  });
  const byDate = createMemo(() => new Map(days().map((d) => [d.date, d])));
  const format = () =>
    by() === "count" ? formatNum : by() === "errors" ? (v: number) => share(v, 1) : formatMs;
  return (
    <ChartCard
      testId="pm2-heatmap"
      class={props.class}
      title={props.title ?? "Day × hour"}
      controls={
        <ChartTabs
          label="Shade cells by"
          mode="pm2"
          value={by()}
          onChange={setBy}
          options={[
            { value: "count", label: "Requests" },
            { value: "errors", label: "Error rate" },
            { value: "p95", label: "p95" },
          ]}
        />
      }
    >
      <Heatmap
        rows={rows()}
        color={by() === "errors" ? c().error : c().accent.pm2}
        format={format()}
        details={(row, hour) => {
          const h = byDate().get(row.key)?.hourlyStats[hour];
          return {
            title: `${row.label} · ${String(hour).padStart(2, "0")}:00`,
            rows: h
              ? [
                  { name: "requests", value: formatNum(h.count) },
                  {
                    name: "errors",
                    value: `${formatNum(h.errorCount)} (${share(h.errorCount, h.count)})`,
                  },
                  { name: "p95", value: h.count > 0 ? formatMs(h.p95Ms) : "—" },
                ]
              : [{ name: "requests", value: "0" }],
          };
        }}
      />
    </ChartCard>
  );
}

/** The day × hour grid needs a few days to show a pattern, and no single date picked. */
export function pm2ShowHeatmap(): boolean {
  return (
    analysisState.filters.dateFilter === "all" &&
    (analysisState.result?.dailyStats.length ?? 0) >= 3
  );
}

type ChartTab = "requests" | "latency" | "distribution" | "top" | "heatmap";

/** One chart card whose header is a tab strip; shows the picked tab's chart. */
function TabbedChart(props: {
  label: string;
  tabs: { value: ChartTab; label: string }[];
  onSelect: (key: string) => void;
}) {
  const [picked, setPicked] = createSignal<ChartTab | null>(null);
  // A picked tab that is no longer offered (heatmap after picking one date) falls back.
  const tab = (): ChartTab => {
    const p = picked();
    return p && props.tabs.some((t) => t.value === p) ? p : props.tabs[0]!.value;
  };
  let card: HTMLDivElement | undefined;
  // Each tab is its own card, so switching rebuilds the strip; keep keyboard focus on it.
  // Only for keyboard use: refocusing after a mouse click would draw a focus ring.
  const pick = (value: ChartTab) => {
    const hadFocus = card?.querySelector(":focus-visible") != null;
    setPicked(value);
    flush();
    if (hadFocus) card?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
  };
  const strip = () => (
    <ChartTabs label={props.label} mode="pm2" value={tab()} onChange={pick} options={props.tabs} />
  );
  return (
    <div
      ref={(el) => {
        card = el;
      }}
    >
      <Switch>
        <Match when={tab() === "requests"}>
          <Pm2TrafficChart metric="requests" title={strip()} />
        </Match>
        <Match when={tab() === "latency"}>
          <Pm2TrafficChart metric="latency" title={strip()} />
        </Match>
        <Match when={tab() === "distribution"}>
          <Pm2LatencyDistribution title={strip()} />
        </Match>
        <Match when={tab() === "top"}>
          <Pm2TopEndpoints title={strip()} onSelect={props.onSelect} />
        </Match>
        <Match when={tab() === "heatmap"}>
          <Pm2Heatmap title={strip()} />
        </Match>
      </Switch>
    </div>
  );
}

/** The PM2 charts as two normal-height tabbed cards: traffic over time, then latency. */
export function Pm2ChartPanel(props: { onSelect: (key: string) => void; class?: string }) {
  const timeTabs = () => {
    const out: { value: ChartTab; label: string }[] = [
      { value: "requests", label: "Requests" },
      { value: "latency", label: "Latency" },
    ];
    if (pm2ShowHeatmap()) out.push({ value: "heatmap", label: "Day × hour" });
    return out;
  };
  return (
    <div id="pm2-charts" class={cn("flex flex-col gap-3", props.class)}>
      <TabbedChart label="Traffic charts" tabs={timeTabs()} onSelect={props.onSelect} />
      <TabbedChart
        label="Latency charts"
        tabs={[
          { value: "distribution", label: "Distribution" },
          { value: "top", label: "Top endpoints" },
        ]}
        onSelect={props.onSelect}
      />
    </div>
  );
}
