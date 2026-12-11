import { useDeferredValue, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { useNginxStore } from "../../store/nginxStore";
import type { NginxMetric, NginxResult, NginxTimeBucket } from "../../nginx/types";
import type { StatusFamily } from "../../parser";
import { formatBytes, formatCompact, formatMs, formatMsTick, formatNum } from "../../utils/format";
import { cn } from "../../utils/cn";
import { ChartCard, ChartEmpty, ChartTabs, share, useChartColors } from "../charts/kit";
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
  compactBytes,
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

function measuredCount(result: NginxResult, metric: NginxMetric): number {
  return metric === "request"
    ? result.summary.requestTime.count
    : result.summary.upstreamTime.count;
}

/** Timeline points for the chosen interval, with quiet periods filled in. */
function useTimeline(result: NginxResult, metric: NginxMetric) {
  const hourly = useDeferredValue(result.hourlyStats);
  const daily = useDeferredValue(result.dailyStats);
  const firstT = bucketTime(hourly[0]?.label ?? "") ?? 0;
  const lastT = (bucketTime(hourly[hourly.length - 1]?.label ?? "") ?? 0) + HOUR_MS;
  const canHourly = lastT - firstT <= MAX_HOURLY_SPAN;
  const [picked, setPicked] = useState<Granularity | null>(null);
  const granularity: Granularity = !canHourly
    ? "day"
    : (picked ?? defaultGranularity(firstT, lastT));
  const data = useMemo(() => {
    const buckets = granularity === "day" ? daily : hourly;
    const points: TimelinePoint[] = [];
    for (const bucket of buckets) {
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
    return fillGaps(points, granularity === "day" ? DAY_MS : HOUR_MS, (t) => ({
      t,
      ok: 0,
      client: 0,
      server: 0,
      p50: null,
      p95: null,
      p99: null,
      bytes: 0,
    }));
  }, [hourly, daily, granularity, metric]);
  const toggle =
    canHourly && daily.length > 1 ? (
      <ChartTabs
        label="Interval"
        mode="nginx"
        value={granularity}
        onChange={setPicked}
        options={[
          { value: "hour", label: "Hourly" },
          { value: "day", label: "Daily" },
        ]}
      />
    ) : null;
  return { data, granularity, multiDay: daily.length > 1, toggle };
}

/**
 * Requests by status class, then latency (and bandwidth), on one time axis. `compact`
 * is the overview's side panel; the Traffic view shows bandwidth too.
 */
export function NginxTimelineChart({
  result,
  metric,
  title,
  compact = false,
}: {
  result: NginxResult;
  metric: NginxMetric;
  title?: ReactNode;
  compact?: boolean;
}) {
  const c = useChartColors();
  const { data, granularity, multiDay, toggle } = useTimeline(result, metric);
  const panels: TimelinePanel[] = [
    {
      id: "requests",
      label: "Requests",
      kind: "stack",
      height: compact ? 120 : 130,
      format: formatNum,
      tick: formatCompact,
      totalLabel: "requests",
      series: [
        { key: "ok", label: "Below 400", color: c.accent.nginx },
        { key: "client", label: "4xx", color: c.warn },
        { key: "server", label: "5xx", color: c.error },
      ],
    },
  ];
  if (measuredCount(result, metric) > 0)
    panels.push({
      id: "latency",
      label: metric === "request" ? "Request time" : "Upstream time",
      kind: "lines",
      height: compact ? 100 : 110,
      format: formatMs,
      tick: formatMsTick,
      series: [
        { key: "p50", label: "p50", color: c.pct[0]! },
        { key: "p95", label: "p95", color: c.pct[1]! },
        { key: "p99", label: "p99", color: c.pct[2]! },
      ],
    });
  if (!compact)
    panels.push({
      id: "bandwidth",
      label: "Bandwidth",
      kind: "area",
      height: 80,
      format: formatBytes,
      tick: compactBytes,
      series: [{ key: "bytes", label: "Body bytes", color: c.accent.nginx }],
    });
  return (
    <ChartCard
      testId="nginx-timeline"
      title={title ?? "Traffic over time"}
      meta={title ? undefined : granularity === "day" ? "per day" : "per hour"}
      controls={toggle}
    >
      {data.length === 0 ? (
        <ChartEmpty height={240}>No requests match these filters.</ChartEmpty>
      ) : (
        <SyncedTimeline data={data} granularity={granularity} multiDay={multiDay} panels={panels} />
      )}
    </ChartCard>
  );
}

export function NginxLatencyDistribution({
  result,
  metric,
}: {
  result: NginxResult;
  metric: NginxMetric;
}) {
  const c = useChartColors();
  const s = result.summary;
  const time = metric === "request" ? s.requestTime : s.upstreamTime;
  return (
    <ChartCard
      testId="nginx-latency-distribution"
      title="Latency distribution"
      meta={`${formatNum(time.count)} timed · ${metric === "request" ? "request time" : "upstream time"}`}
    >
      <LatencyHistogram
        bins={metric === "request" ? s.requestBins : s.upstreamBins}
        color={c.accent.nginx}
        unit="timed requests"
        height={220}
        markers={[
          { label: "p50", ms: time.p50Ms },
          { label: "p95", ms: time.p95Ms },
          { label: "p99", ms: time.p99Ms },
        ]}
      />
    </ChartCard>
  );
}

type HeatBy = "count" | "errors" | "p95";

/** Day × hour of day from the hourly buckets; worth showing from three days up. */
function NginxHeatmap({ result, metric }: { result: NginxResult; metric: NginxMetric }) {
  const c = useChartColors();
  const [by, setBy] = useState<HeatBy>("count");
  const measured = measuredCount(result, metric) > 0;
  const view: HeatBy = by === "p95" && !measured ? "count" : by;
  const { rows, cellOf } = useMemo(() => {
    const byDate = new Map<string, (NginxTimeBucket | null)[]>();
    for (const bucket of result.hourlyStats) {
      const date = bucket.label.slice(0, 10);
      const hour = Number(bucket.label.slice(11, 13));
      let cells = byDate.get(date);
      if (!cells) byDate.set(date, (cells = Array.from({ length: 24 }, () => null)));
      if (hour >= 0 && hour < 24) cells[hour] = bucket;
    }
    const rows: HeatmapRow[] = [...byDate.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, cells]) => ({
        key: date,
        label: formatWeekdayDay(bucketTime(date) ?? 0),
        cells: cells.map((b) =>
          !b || b.count === 0
            ? null
            : view === "count"
              ? b.count
              : view === "errors"
                ? b.errorCount / b.count
                : bucketLatency(b, metric).p95Ms,
        ),
      }));
    return { rows, cellOf: (date: string, hour: number) => byDate.get(date)?.[hour] ?? null };
  }, [result.hourlyStats, view, metric]);
  if (rows.length < 3) return null;
  return (
    <ChartCard
      testId="nginx-heatmap"
      title="Day × hour"
      controls={
        <ChartTabs
          label="Shade cells by"
          mode="nginx"
          value={view}
          onChange={setBy}
          options={[
            { value: "count", label: "Requests" },
            { value: "errors", label: "Error rate" },
            ...(measured ? [{ value: "p95" as const, label: "p95" }] : []),
          ]}
        />
      }
    >
      <Heatmap
        rows={rows}
        color={view === "errors" ? c.error : c.accent.nginx}
        format={view === "count" ? formatNum : view === "errors" ? (v) => share(v, 1) : formatMs}
        details={(row, hour) => {
          const b = cellOf(row.key, hour);
          const time = b ? bucketLatency(b, metric) : null;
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
  );
}

/** HTTP status mix; clicking a family applies it as the status filter. */
export function NginxStatusCard({ result }: { result: NginxResult }) {
  const { statusFamily, statusCode, isParsing } = useNginxStore(
    useShallow((s) => ({
      statusFamily: s.filters.statusFamily,
      statusCode: s.filters.statusCode,
      isParsing: s.isParsing,
    })),
  );
  const [showAll, setShowAll] = useState(false);
  const total = result.summary.count;
  const families = useMemo(() => {
    const sums = new Map<StatusTone, number>();
    for (const row of result.statusCounts) {
      const tone = statusTone(row.status);
      sums.set(tone, (sums.get(tone) ?? 0) + row.count);
    }
    return toneOrder.flatMap((tone) => {
      const count = sums.get(tone);
      return count ? [[tone, count] as const] : [];
    });
  }, [result.statusCounts]);
  const codes = useMemo(
    () => [...result.statusCounts].sort((a, b) => b.count - a.count),
    [result.statusCounts],
  );
  return (
    <ChartCard testId="nginx-status-card" title="Status codes">
      <div className="px-1.5 pt-1">
        <div className="flex h-2 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
          {families.map(([tone, count]) => (
            <span
              key={tone}
              title={`${toneLabel[tone]}: ${formatNum(count)}`}
              style={{
                width: `${(count * 100) / Math.max(1, total)}%`,
                background: toneColor[tone],
              }}
            />
          ))}
        </div>
        <div className="mt-2.5 grid grid-cols-2 gap-1.5">
          {families.map(([tone, count]) => {
            const family = familyOf[tone];
            const active = statusFamily === family && family !== "all";
            return (
              <button
                key={tone}
                type="button"
                disabled={isParsing || family === "all"}
                aria-pressed={active}
                onClick={() =>
                  updateNginxFilters({ statusFamily: active ? "all" : family, statusCode: 0 })
                }
                className={cn(
                  "flex items-center gap-2 rounded-md px-2 py-1 text-left text-[11px] ring-1 ring-transparent hover:bg-slate-50 dark:hover:bg-slate-800",
                  active &&
                    "bg-violet-50 ring-violet-200 dark:bg-violet-950/40 dark:ring-violet-800",
                )}
              >
                <span
                  className="size-2 shrink-0 rounded-full"
                  style={{ background: toneColor[tone] }}
                />
                <span className="min-w-0 flex-1 truncate text-slate-600 dark:text-slate-300">
                  {toneLabel[tone]}
                </span>
                <span className="font-semibold tabular-nums text-slate-800 dark:text-slate-100">
                  {percent(count, total)}
                </span>
              </button>
            );
          })}
        </div>
        <ul className="mt-2.5 flex flex-col divide-y divide-slate-100 border-t border-slate-100 text-xs dark:divide-slate-800 dark:border-slate-800">
          {(showAll ? codes : codes.slice(0, 8)).map((row) => {
            const active = statusCode === row.status;
            return (
              <li key={row.status}>
                <button
                  type="button"
                  disabled={isParsing}
                  aria-pressed={active}
                  title={active ? "Clear status filter" : `Show only ${row.status} responses`}
                  onClick={() => filterNginxStatusCode(active ? 0 : row.status)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded px-1 py-1 tabular-nums hover:bg-slate-50 dark:hover:bg-slate-800",
                    active && "bg-violet-50 dark:bg-violet-950/40",
                  )}
                >
                  <span
                    className="w-9 rounded py-0.5 text-center text-[10px] font-semibold text-white"
                    style={{ background: toneColor[statusTone(row.status)] }}
                  >
                    {row.status}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-left text-[11px] text-slate-500 dark:text-slate-400">
                    {statusText.get(row.status) ?? ""}
                  </span>
                  <span className="text-right text-slate-700 dark:text-slate-200">
                    {formatNum(row.count)}
                  </span>
                  <span className="w-12 text-right text-[11px] text-slate-500">
                    {percent(row.count, total)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {codes.length > 8 && (
          <button
            type="button"
            onClick={() => setShowAll(!showAll)}
            className={cn(mutedClass, "mt-1 font-medium text-violet-700 dark:text-violet-300")}
          >
            {showAll ? "Show fewer codes" : `Show all ${codes.length} codes`}
          </button>
        )}
      </div>
    </ChartCard>
  );
}

function Highlight({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="min-w-0 bg-white px-3 py-2 dark:bg-slate-900">
      <div className="text-xs font-medium text-slate-500 dark:text-slate-400">{label}</div>
      <div className="mt-0.5 flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-mono-data text-sm font-semibold text-slate-900 dark:text-slate-100">
          {value}
        </span>
        <span className="truncate text-[10px] text-slate-500 dark:text-slate-400">{detail}</span>
      </div>
    </div>
  );
}

export function NginxTrafficView({ result, metric }: { result: NginxResult; metric: NginxMetric }) {
  const highlights = useMemo(() => {
    let busiest: NginxTimeBucket | null = null;
    let slowest: NginxTimeBucket | null = null;
    let worstErrors: NginxTimeBucket | null = null;
    for (const bucket of result.hourlyStats) {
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
  }, [result.hourlyStats, metric]);
  if (result.summary.count === 0) {
    return (
      <ChartCard title="Traffic">
        <ChartEmpty height={160}>No requests match these filters.</ChartEmpty>
      </ChartCard>
    );
  }
  const { busiest, slowest, worstErrors } = highlights;
  const measured = measuredCount(result, metric) > 0;
  const profiled = result.summary.requestTime.count > 0 || result.summary.upstreamTime.count > 0;
  return (
    <div className="flex flex-col gap-3">
      <div
        className={cn(
          "grid gap-px overflow-hidden rounded-lg border border-slate-200 bg-slate-200 dark:border-slate-800 dark:bg-slate-800",
          slowest ? "sm:grid-cols-3" : "sm:grid-cols-2",
        )}
      >
        {busiest && (
          <Highlight
            label="Busiest hour"
            value={busiest.label}
            detail={`${formatNum(busiest.count)} requests · ${formatBytes(busiest.bodyBytes)}`}
          />
        )}
        {slowest && (
          <Highlight
            label="Slowest hour (p95)"
            value={slowest.label}
            detail={`p95 ${latency(bucketLatency(slowest, metric).p95Ms)} · avg ${latency(bucketLatency(slowest, metric).avgMs)}`}
          />
        )}
        {worstErrors && (
          <Highlight
            label="Highest error rate"
            value={worstErrors.label}
            detail={`${percent(worstErrors.errorCount, worstErrors.count)} · ${formatNum(worstErrors.errorCount)} of ${formatNum(worstErrors.count)}`}
          />
        )}
      </div>
      <div className="grid items-start gap-3 xl:grid-cols-3">
        <div className="min-w-0 xl:col-span-2">
          <NginxTimelineChart result={result} metric={metric} />
        </div>
        <NginxStatusCard result={result} />
      </div>
      {(measured || profiled) && (
        <div className={cn("grid items-start gap-3", measured && profiled && "lg:grid-cols-2")}>
          {measured && <NginxLatencyDistribution result={result} metric={metric} />}
          {profiled && <NginxLatencyProfile result={result} />}
        </div>
      )}
      <NginxHeatmap result={result} metric={metric} />
    </div>
  );
}
