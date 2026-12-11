import { useDeferredValue, useMemo, useState } from "react";
import {
  CartesianGrid,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
  ZAxis,
} from "recharts";
import { useShallow } from "zustand/react/shallow";
import type { MongoQueryPattern, MongoTimelineBucket } from "../../mongo/types";
import { useMongoStore } from "../../store/mongoStore";
import {
  formatCompact,
  formatDuration,
  formatMs,
  formatMsTick,
  formatNum,
  formatRatio,
} from "../../utils/format";
import {
  axisProps,
  CHART_MARGIN,
  ChartCard,
  ChartEmpty,
  ChartLegend,
  ChartTabs,
  share,
  TooltipCard,
  useChartColors,
  xAxisProps,
} from "../charts/kit";
import { LatencyHistogram } from "../charts/Histogram";
import { RankedBars, type RankedItem } from "../charts/RankedBars";
import { SyncedTimeline, type TimelinePoint } from "../charts/SyncedTimeline";
import {
  DAY_MS,
  defaultGranularity,
  fillGaps,
  HOUR_MS,
  MAX_HOURLY_SPAN,
  type Granularity,
} from "../charts/time";

const EMPTY_TIMELINE: MongoTimelineBucket[] = [];
const EMPTY_PATTERNS: MongoQueryPattern[] = [];
const MAP_LIMIT = 300;
/** Log-axis domain with room around the outermost points. */
const LOG_PAD: [(min: number) => number, (max: number) => number] = [
  (min) => min / 1.6,
  (max) => max * 1.6,
];

/** Ticks for a log axis: powers of ten, or 1-2-5 steps when the range spans under three decades. */
function logTicks(min: number, max: number): number[] {
  const lo = Math.floor(Math.log10(min / 1.6));
  const hi = Math.ceil(Math.log10(max * 1.6));
  const steps = hi - lo < 3 ? [1, 2, 5] : [1];
  const ticks: number[] = [];
  for (let e = lo; e <= hi; e++)
    for (const m of steps) {
      const v = m * 10 ** e;
      if (v >= min / 1.6 && v <= max * 1.6) ticks.push(v);
    }
  return ticks;
}

const { setActiveSlowQuery } = useMongoStore.getState();

function openPattern(p: MongoQueryPattern) {
  const { userFilter } = useMongoStore.getState().filters;
  setActiveSlowQuery(
    userFilter !== "all" && !p.exampleQuery.user
      ? { ...p.exampleQuery, user: userFilter }
      : p.exampleQuery,
  );
}

function toPoint(b: MongoTimelineBucket): TimelinePoint {
  return {
    t: b.t,
    indexed: b.queryCount - b.collscanCount,
    collscan: b.collscanCount,
    avg: b.avgDurationMs,
    p95: b.p95DurationMs,
  };
}

const emptyPoint = (t: number): TimelinePoint => ({
  t,
  indexed: 0,
  collscan: 0,
  avg: null,
  p95: null,
});

export function MongoTimelineChart({ className }: { className?: string }) {
  const c = useChartColors();
  const { hourly, daily } = useMongoStore(
    useShallow((s) => ({
      hourly: s.result?.hourlyTimeline ?? EMPTY_TIMELINE,
      daily: s.result?.dailyTimeline ?? EMPTY_TIMELINE,
    })),
  );
  const first = hourly[0]?.t ?? 0;
  const last = (hourly[hourly.length - 1]?.t ?? 0) + HOUR_MS;
  const canHourly = last - first <= MAX_HOURLY_SPAN;
  const [picked, setPicked] = useState<Granularity | null>(null);
  const granularity: Granularity = !canHourly ? "day" : (picked ?? defaultGranularity(first, last));
  const source = useDeferredValue(granularity === "day" ? daily : hourly);
  const data = useMemo(
    () => fillGaps(source.map(toPoint), granularity === "day" ? DAY_MS : HOUR_MS, emptyPoint),
    [source, granularity],
  );
  return (
    <ChartCard
      testId="mongo-latency-chart"
      className={className}
      title="Slow queries over time"
      meta={`per ${granularity} · UTC`}
      controls={
        canHourly &&
        daily.length > 1 && (
          <ChartTabs
            label="Interval"
            mode="mongo"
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
      {data.length === 0 ? (
        <ChartEmpty height={260}>No timestamped slow queries match the filters.</ChartEmpty>
      ) : (
        <SyncedTimeline
          data={data}
          granularity={granularity}
          multiDay={daily.length > 1}
          panels={[
            {
              id: "queries",
              label: "Slow queries",
              kind: "stack",
              height: 120,
              format: formatNum,
              tick: formatCompact,
              totalLabel: "slow queries",
              series: [
                { key: "indexed", label: "Indexed", color: c.indexed },
                { key: "collscan", label: "COLLSCAN", color: c.collscan },
              ],
            },
            {
              id: "duration",
              label: "Duration",
              kind: "lines",
              height: 110,
              format: formatMs,
              tick: formatMsTick,
              series: [
                { key: "avg", label: "Avg", color: c.pct[0]! },
                { key: "p95", label: "p95", color: c.pct[2]! },
              ],
            },
          ]}
        />
      )}
    </ChartCard>
  );
}

export function MongoDurationChart({ className }: { className?: string }) {
  const c = useChartColors();
  const { bins, summary } = useMongoStore(
    useShallow((s) => ({ bins: s.result?.durationBins, summary: s.result?.summary })),
  );
  return (
    <ChartCard
      testId="mongo-duration-chart"
      className={className}
      title="Duration distribution"
      meta={summary ? `${formatNum(summary.slowQueryCount)} slow queries` : undefined}
    >
      <LatencyHistogram
        bins={bins ?? []}
        color={c.accent.mongo}
        unit="slow queries"
        height={232}
        markers={[
          { label: "p50", ms: summary?.p50DurationMs },
          { label: "p95", ms: summary?.p95DurationMs },
          { label: "p99", ms: summary?.p99DurationMs },
        ]}
      />
    </ChartCard>
  );
}

type MapPoint = {
  p: MongoQueryPattern;
  count: number;
  avg: number;
  total: number;
};

/** Every query shape placed by how often it ran and how slow it was; area is total time. */
export function MongoPatternMap({ className }: { className?: string }) {
  const c = useChartColors();
  const patterns = useDeferredValue(useMongoStore((s) => s.result?.patterns ?? EMPTY_PATTERNS));
  const { indexed, collscan, shown, xTicks } = useMemo(() => {
    const top = [...patterns]
      .filter((p) => p.count > 0 && p.avgDurationMs > 0)
      .sort((a, b) => b.totalDurationMs - a.totalDurationMs)
      .slice(0, MAP_LIMIT);
    const toPoint = (p: MongoQueryPattern): MapPoint => ({
      p,
      count: p.count,
      avg: p.avgDurationMs,
      total: p.totalDurationMs,
    });
    return {
      indexed: top.filter((p) => !p.isCollscan).map(toPoint),
      collscan: top.filter((p) => p.isCollscan).map(toPoint),
      shown: top.length,
      xTicks:
        top.length > 0
          ? logTicks(Math.min(...top.map((p) => p.count)), Math.max(...top.map((p) => p.count)))
          : [],
    };
  }, [patterns]);

  return (
    <ChartCard
      testId="mongo-pattern-map"
      className={className}
      title="Query shapes"
      meta={
        patterns.length > shown
          ? `top ${formatNum(shown)} of ${formatNum(patterns.length)} · size = total time`
          : `${formatNum(shown)} · size = total time`
      }
      controls={
        <ChartLegend
          items={[
            { label: "Indexed", color: c.indexed },
            { label: "COLLSCAN", color: c.collscan },
          ]}
        />
      }
    >
      {shown === 0 ? (
        <ChartEmpty height={300}>No query shapes match the filters.</ChartEmpty>
      ) : (
        <>
          <div className="relative flex-1" style={{ minHeight: 300 }}>
            <div className="absolute inset-0">
              <ResponsiveContainer width="100%" height="100%">
                <ScatterChart margin={{ ...CHART_MARGIN, right: 16, bottom: 14 }}>
                  <CartesianGrid stroke={c.grid} />
                  <XAxis
                    type="number"
                    dataKey="count"
                    name="Executions"
                    scale="log"
                    domain={LOG_PAD}
                    ticks={xTicks}
                    {...xAxisProps(c)}
                    tickFormatter={(v: number) => formatCompact(v)}
                    label={{
                      value: "Executions (log)",
                      position: "insideBottomRight",
                      offset: -12,
                      fontSize: 11,
                      fill: c.tick,
                    }}
                  />
                  <YAxis
                    type="number"
                    dataKey="avg"
                    name="Avg duration"
                    scale="log"
                    domain={LOG_PAD}
                    width={52}
                    {...axisProps(c)}
                    tickFormatter={(v: number) => formatMsTick(v)}
                    label={{
                      value: "Avg duration (log)",
                      angle: -90,
                      position: "insideLeft",
                      offset: 10,
                      fontSize: 11,
                      fill: c.tick,
                      style: { textAnchor: "middle" },
                    }}
                  />
                  <ZAxis type="number" dataKey="total" range={[40, 560]} />
                  <Tooltip
                    isAnimationActive={false}
                    cursor={{ stroke: c.axis }}
                    content={({ active, payload }) => {
                      if (!active || !payload?.length) return null;
                      // SAFETY: scatter payloads carry the MapPoint built above.
                      const { p } = payload[0]!.payload as MapPoint;
                      return (
                        <TooltipCard
                          title={
                            <span className="font-mono-data">
                              {p.op} {p.ns}
                            </span>
                          }
                          rows={[
                            {
                              name: p.isCollscan ? "COLLSCAN" : p.planSummary || "indexed",
                              value: formatDuration(p.totalDurationMs),
                              color: p.isCollscan ? c.collscan : c.indexed,
                            },
                            { name: "executions", value: formatNum(p.count) },
                            { name: "avg", value: formatMs(p.avgDurationMs) },
                            { name: "p95", value: formatMs(p.p95DurationMs) },
                            { name: "examined / returned", value: formatRatio(p.scanRatio) },
                          ]}
                        />
                      );
                    }}
                  />
                  {[
                    { name: "Indexed", data: indexed, color: c.indexed },
                    { name: "COLLSCAN", data: collscan, color: c.collscan },
                  ].map((series) => (
                    <Scatter
                      key={series.name}
                      name={series.name}
                      data={series.data}
                      fill={series.color}
                      fillOpacity={0.7}
                      stroke={c.surface}
                      strokeWidth={1.5}
                      isAnimationActive={false}
                      className="cursor-pointer"
                      onClick={(point) => {
                        // SAFETY: every point's payload is the MapPoint it was built from.
                        const p = (point.payload as MapPoint | undefined)?.p;
                        if (p) openPattern(p);
                      }}
                    />
                  ))}
                </ScatterChart>
              </ResponsiveContainer>
            </div>
          </div>
        </>
      )}
    </ChartCard>
  );
}

type CostBy = "collections" | "operations" | "users";

/** Where slow-query time goes: by collection, operation, or user. */
export function MongoTimeCost({ className }: { className?: string }) {
  const c = useChartColors();
  const [by, setBy] = useState<CostBy>("collections");
  const { collections, patterns, users } = useMongoStore(
    useShallow((s) => ({
      collections: s.result?.collections,
      patterns: s.result?.patterns,
      users: s.result?.users,
    })),
  );
  const items = useMemo((): RankedItem[] => {
    type Row = { key: string; label: string; total: number; count: number; collscan: number };
    let rows: Row[] = [];
    if (by === "collections") {
      rows = (collections ?? []).map((x) => ({
        key: x.ns,
        label: x.ns,
        total: x.totalDurationMs,
        count: x.queryCount,
        collscan: x.collscanCount,
      }));
    } else if (by === "operations") {
      const map = new Map<string, Row>();
      for (const p of patterns ?? []) {
        const row = map.get(p.op) ?? { key: p.op, label: p.op, total: 0, count: 0, collscan: 0 };
        row.total += p.totalDurationMs;
        row.count += p.count;
        row.collscan += p.collscanCount;
        map.set(p.op, row);
      }
      rows = [...map.values()];
    } else {
      rows = (users ?? []).map((u) => ({
        key: `${u.userName}@${u.authDb}`,
        label: u.userName || "(unauthenticated)",
        total: u.totalDurationMs,
        count: u.slowQueryCount,
        collscan: u.collscanCount,
      }));
    }
    const grand = rows.reduce((sum, r) => sum + r.total, 0);
    return rows
      .filter((r) => r.total > 0)
      .sort((a, b) => b.total - a.total)
      .slice(0, 8)
      .map((r) => ({
        key: r.key,
        title: r.label,
        value: r.total,
        label: (
          <span className="min-w-0 truncate font-mono-data text-[12px] text-slate-800 [direction:rtl] dark:text-slate-200">
            <bdi>{r.label}</bdi>
          </span>
        ),
        display: share(r.total, grand),
        detail: `${formatDuration(r.total)} · ${formatNum(r.count)} queries${
          r.collscan > 0 ? ` · ${share(r.collscan, r.count)} COLLSCAN` : ""
        }`,
      }));
  }, [by, collections, patterns, users]);

  return (
    <ChartCard
      testId="mongo-time-cost"
      className={className}
      title="Where time goes"
      controls={
        <ChartTabs
          label="Group time by"
          mode="mongo"
          value={by}
          onChange={setBy}
          options={[
            { value: "collections", label: "Collections" },
            { value: "operations", label: "Operations" },
            ...(users && users.length > 0 ? [{ value: "users" as const, label: "Users" }] : []),
          ]}
        />
      }
    >
      {items.length === 0 ? (
        <ChartEmpty height={300}>Nothing matches the filters.</ChartEmpty>
      ) : (
        <RankedBars items={items} color={c.accent.mongo} />
      )}
    </ChartCard>
  );
}

export function MongoCharts() {
  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-3 xl:grid-cols-3">
        <MongoTimelineChart className="xl:col-span-2" />
        <MongoDurationChart />
      </div>
      <div className="grid gap-3 xl:grid-cols-3">
        <MongoPatternMap className="xl:col-span-2" />
        <MongoTimeCost />
      </div>
    </div>
  );
}
