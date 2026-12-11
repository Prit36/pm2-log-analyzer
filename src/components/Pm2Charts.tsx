import { useDeferredValue, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { AggregatedEndpoint } from "../parser";
import { EMPTY_DAILY, EMPTY_HOURLY, useAnalysisStore } from "../store/analysisStore";
import { formatCompact, formatDuration, formatMs, formatMsTick, formatNum } from "../utils/format";
import { LATENCY_BIN_COUNT } from "../utils/latencyBins";
import { MethodBadge } from "./ApiTable";
import { ChartCard, ChartEmpty, ChartTabs, share, useChartColors } from "./charts/kit";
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

function useDays() {
  const { daily, hourly, dateFilter } = useAnalysisStore(
    useShallow((s) => ({
      daily: s.result?.dailyStats ?? EMPTY_DAILY,
      hourly: s.result?.hourlyStats ?? EMPTY_HOURLY,
      dateFilter: s.filters.dateFilter,
    })),
  );
  const days = useMemo(
    () =>
      daily.filter(
        (d) => (dateFilter === "all" || d.date === dateFilter) && bucketTime(d.date) != null,
      ),
    [daily, dateFilter],
  );
  return { days: useDeferredValue(days), hourly: useDeferredValue(hourly), dateFilter };
}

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

/** Requests (successful vs ≥ 400) above latency, over the log's own time span. */
export function Pm2TrafficChart({ className }: { className?: string }) {
  const c = useChartColors();
  const { days, hourly } = useDays();
  const first = days.length > 0 ? bucketTime(days[0]!.date)! : 0;
  const last = days.length > 0 ? bucketTime(days[days.length - 1]!.date)! + DAY_MS : 0;
  const canHourly = last - first <= MAX_HOURLY_SPAN;
  const [picked, setPicked] = useState<Granularity | null>(null);
  const granularity: Granularity =
    days.length === 0 ? "hour" : !canHourly ? "day" : (picked ?? defaultGranularity(first, last));
  const undated = days.length === 0;

  const data = useMemo(() => {
    if (undated) {
      // No dated lines: fall back to the hour-of-day profile.
      return hourly.map((h) =>
        point(h.hour * HOUR_MS, h.count, h.errorCount, h.avgMs, h.p95Ms, h.p99Ms),
      );
    }
    if (granularity === "day") {
      return fillGaps(
        days.map((d) =>
          point(bucketTime(d.date)!, d.count, d.errorCount, d.avgMs, d.p95Ms, d.p99Ms),
        ),
        DAY_MS,
        emptyPoint,
      );
    }
    const points: TimelinePoint[] = [];
    for (const d of days) {
      const dayT = bucketTime(d.date)!;
      for (const h of d.hourlyStats) {
        if (h.count > 0)
          points.push(
            point(dayT + h.hour * HOUR_MS, h.count, h.errorCount, h.avgMs, h.p95Ms, h.p99Ms),
          );
      }
    }
    return fillGaps(points, HOUR_MS, emptyPoint);
  }, [days, hourly, granularity, undated]);

  const hasData = data.some((p) => (p.ok ?? 0) + (p.errors ?? 0) > 0);
  return (
    <ChartCard
      id="pm2-charts"
      testId="pm2-traffic-chart"
      className={className}
      title="Traffic over time"
      meta={undated ? "by hour of day" : granularity === "day" ? "per day" : "per hour"}
      controls={
        !undated &&
        canHourly &&
        days.length > 1 && (
          <ChartTabs
            label="Interval"
            mode="pm2"
            value={granularity}
            onChange={setPicked}
            options={[
              { value: "hour", label: "Hourly" },
              { value: "day", label: "Daily" },
            ]}
          />
        )
      }
    >
      {!hasData ? (
        <ChartEmpty height={260}>No requests in this period.</ChartEmpty>
      ) : (
        <SyncedTimeline
          data={data}
          granularity={granularity}
          multiDay={days.length > 1}
          {...(undated
            ? {
                titleFor: (t: number) => `${String(t / HOUR_MS).padStart(2, "0")}:00 (all days)`,
              }
            : {})}
          panels={[
            {
              id: "requests",
              label: "Requests",
              kind: "stack",
              height: 120,
              format: formatNum,
              tick: formatCompact,
              totalLabel: "requests",
              series: [
                { key: "ok", label: "Below 400", color: c.accent.pm2 },
                { key: "errors", label: "Errors (≥ 400)", color: c.error },
              ],
            },
            {
              id: "latency",
              label: "Latency",
              kind: "lines",
              height: 110,
              format: formatMs,
              tick: formatMsTick,
              series: [
                { key: "avg", label: "Avg", color: c.pct[0]! },
                { key: "p95", label: "p95", color: c.pct[1]! },
                { key: "p99", label: "p99", color: c.pct[2]! },
              ],
            },
          ]}
        />
      )}
    </ChartCard>
  );
}

/** Requests per response-time bucket, summed over every endpoint matching the filters. */
export function Pm2LatencyDistribution({
  rows,
  className,
}: {
  rows: AggregatedEndpoint[];
  className?: string;
}) {
  const c = useChartColors();
  const deferred = useDeferredValue(rows);
  const bins = useMemo(() => {
    const sum = new Float64Array(LATENCY_BIN_COUNT);
    for (const row of deferred) {
      const b = row.latencyBins;
      for (let i = 0; i < LATENCY_BIN_COUNT; i++) sum[i]! += b[i] ?? 0;
    }
    return sum;
  }, [deferred]);
  let total = 0;
  for (const count of bins) total += count;
  return (
    <ChartCard
      testId="pm2-latency-distribution"
      className={className}
      title="Response time distribution"
      meta={`${formatNum(total)} requests`}
    >
      <LatencyHistogram bins={bins} color={c.accent.pm2} unit="requests" height={232} />
    </ChartCard>
  );
}

type RankBy = "time" | "p95" | "errors";

/** The endpoints that cost the most time, are slowest, or fail most; rows open the inspector. */
export function Pm2TopEndpoints({
  rows,
  onSelect,
  className,
}: {
  rows: AggregatedEndpoint[];
  onSelect: (key: string) => void;
  className?: string;
}) {
  const c = useChartColors();
  const [by, setBy] = useState<RankBy>("time");
  const deferred = useDeferredValue(rows);
  const items = useMemo((): RankedItem[] => {
    let totalTime = 0;
    let totalErrors = 0;
    for (const r of deferred) {
      totalTime += r.count * r.avgMs;
      totalErrors += r.errorCount;
    }
    const value = (r: AggregatedEndpoint) =>
      by === "time" ? r.count * r.avgMs : by === "p95" ? r.p95Ms : r.errorCount;
    return deferred
      .filter((r) => value(r) > 0)
      .sort((a, b) => value(b) - value(a))
      .slice(0, TOP_COUNT)
      .map((r) => ({
        key: r.key,
        title: `${r.method} ${r.path}`,
        value: value(r),
        label: (
          <>
            <MethodBadge method={r.method} />
            <span className="min-w-0 truncate font-mono-data text-[12px] text-slate-800 [direction:rtl] dark:text-slate-200">
              <bdi>{r.path}</bdi>
            </span>
          </>
        ),
        display:
          by === "time"
            ? share(value(r), totalTime)
            : by === "p95"
              ? formatMs(r.p95Ms)
              : formatNum(r.errorCount),
        detail:
          by === "time"
            ? `${formatDuration(value(r))} · ${formatNum(r.count)} req`
            : by === "p95"
              ? `p99 ${formatMs(r.p99Ms)} · ${formatNum(r.count)} req`
              : `${share(r.errorCount, r.count)} of ${formatNum(r.count)} · ${share(r.errorCount, totalErrors)} of errors`,
      }));
  }, [deferred, by]);

  return (
    <ChartCard
      testId="pm2-top-endpoints"
      className={className}
      title="Top endpoints"
      controls={
        <ChartTabs
          label="Rank endpoints by"
          mode="pm2"
          value={by}
          onChange={setBy}
          options={[
            { value: "time", label: "Time spent", title: "Share of total response time" },
            { value: "p95", label: "p95", title: "Slowest by 95th percentile" },
            { value: "errors", label: "Errors", title: "Most responses ≥ 400" },
          ]}
        />
      }
    >
      {items.length === 0 ? (
        <ChartEmpty height={200}>
          {by === "errors" ? "No error responses." : "No requests match the filters."}
        </ChartEmpty>
      ) : (
        <RankedBars
          items={items}
          color={by === "errors" ? c.error : c.accent.pm2}
          onSelect={onSelect}
        />
      )}
    </ChartCard>
  );
}

type HeatBy = "count" | "errors" | "p95";

/** Day × hour of day; only shown when the log spans more than one day. */
export function Pm2Heatmap({ className }: { className?: string }) {
  const c = useChartColors();
  const { days } = useDays();
  const [by, setBy] = useState<HeatBy>("count");
  const rows = useMemo(
    (): HeatmapRow[] =>
      days.map((d) => {
        const cells: (number | null)[] = Array.from({ length: 24 }, () => null);
        for (const h of d.hourlyStats) {
          if (h.count === 0) continue;
          cells[h.hour] =
            by === "count" ? h.count : by === "errors" ? h.errorCount / h.count : h.p95Ms;
        }
        return { key: d.date, label: formatWeekdayDay(bucketTime(d.date)!), cells };
      }),
    [days, by],
  );
  const byDate = useMemo(() => new Map(days.map((d) => [d.date, d])), [days]);
  const format =
    by === "count" ? formatNum : by === "errors" ? (v: number) => share(v, 1) : formatMs;
  return (
    <ChartCard
      testId="pm2-heatmap"
      className={className}
      title="Day × hour"
      controls={
        <ChartTabs
          label="Shade cells by"
          mode="pm2"
          value={by}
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
        rows={rows}
        color={by === "errors" ? c.error : c.accent.pm2}
        format={format}
        details={(row, hour) => {
          const h = byDate.get(row.key)?.hourlyStats[hour];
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
export function usePm2ShowHeatmap(): boolean {
  return useAnalysisStore(
    (s) => s.filters.dateFilter === "all" && (s.result?.dailyStats.length ?? 0) >= 3,
  );
}
