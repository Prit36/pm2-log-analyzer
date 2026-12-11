import { createMemo, createSignal, For, Show } from "solid-js";
import type { MongoQueryPattern, MongoTimelineBucket } from "../../mongo/types";
import { mongoState, mongoStore } from "../../store/mongoStore";
import {
  formatCompact,
  formatCountAxisTick,
  formatDuration,
  formatMs,
  formatMsTick,
  formatNum,
  formatRatio,
} from "../../utils/format";
import {
  CHART_MARGIN,
  ChartCard,
  ChartEmpty,
  ChartLegend,
  ChartTabs,
  chartColors,
  FloatingTooltip,
  share,
  TooltipCard,
  X_AXIS_HEIGHT,
} from "../charts/kit";
import { LatencyHistogram } from "../charts/Histogram";
import { RankedBars, type RankedItem } from "../charts/RankedBars";
import { SyncedTimeline, type TimelinePoint } from "../charts/SyncedTimeline";
import { createSize } from "../charts/svg";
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
/** Log axes leave this factor of room around the outermost points. */
const LOG_PAD = 1.6;

/** Ticks for a log axis: powers of ten, or 1-2-5 steps when the range spans under three decades. */
function logTicks(min: number, max: number): number[] {
  const lo = Math.floor(Math.log10(min / LOG_PAD));
  const hi = Math.ceil(Math.log10(max * LOG_PAD));
  const steps = hi - lo < 3 ? [1, 2, 5] : [1];
  const ticks: number[] = [];
  for (let e = lo; e <= hi; e++)
    for (const m of steps) {
      const v = m * 10 ** e;
      if (v >= min / LOG_PAD && v <= max * LOG_PAD) ticks.push(v);
    }
  return ticks;
}

const { setActiveSlowQuery } = mongoStore.getState();

function openPattern(p: MongoQueryPattern) {
  const { userFilter } = mongoStore.getState().filters;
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

export function MongoTimelineChart(props: { class?: string }) {
  const c = chartColors;
  const hourly = () => mongoState.result?.hourlyTimeline ?? EMPTY_TIMELINE;
  const daily = () => mongoState.result?.dailyTimeline ?? EMPTY_TIMELINE;
  const first = () => hourly()[0]?.t ?? 0;
  const last = () => (hourly()[hourly().length - 1]?.t ?? 0) + HOUR_MS;
  const canHourly = () => last() - first() <= MAX_HOURLY_SPAN;
  const [picked, setPicked] = createSignal<Granularity | null>(null);
  const granularity = (): Granularity =>
    !canHourly() ? "day" : (picked() ?? defaultGranularity(first(), last()));
  const data = createMemo(() =>
    fillGaps(
      (granularity() === "day" ? daily() : hourly()).map(toPoint),
      granularity() === "day" ? DAY_MS : HOUR_MS,
      emptyPoint,
    ),
  );
  // One chart at a time: counts and durations are never stacked together.
  const [view, setView] = createSignal<"queries" | "duration">("queries");
  const panels = createMemo(() => [
    view() === "queries"
      ? {
          id: "queries",
          label: "Slow queries",
          kind: "stack" as const,
          height: 240,
          format: formatNum,
          tick: formatCountAxisTick,
          totalLabel: "slow queries",
          series: [
            { key: "indexed", label: "Indexed", color: c().indexed },
            { key: "collscan", label: "COLLSCAN", color: c().collscan },
          ],
        }
      : {
          id: "duration",
          label: "Duration",
          kind: "lines" as const,
          height: 240,
          format: formatMs,
          tick: formatMsTick,
          scale: "log" as const,
          series: [
            { key: "avg", label: "Avg", color: c().muted },
            { key: "p95", label: "p95", color: c().accent.mongo },
          ],
        },
  ]);
  return (
    <ChartCard
      testId="mongo-latency-chart"
      class={props.class}
      title={
        <ChartTabs
          label="Timeline"
          mode="mongo"
          value={view()}
          onChange={setView}
          options={[
            { value: "queries", label: "Slow queries" },
            { value: "duration", label: "Duration" },
          ]}
        />
      }
      meta={`per ${granularity()} · UTC`}
      controls={
        canHourly() && daily().length > 1 ? (
          <ChartTabs
            label="Interval"
            mode="mongo"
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
        when={data().length > 0}
        fallback={
          <ChartEmpty height={260}>No timestamped slow queries match the filters.</ChartEmpty>
        }
      >
        <SyncedTimeline
          data={data()}
          granularity={granularity()}
          multiDay={daily().length > 1}
          panels={panels()}
        />
      </Show>
    </ChartCard>
  );
}

export function MongoDurationChart(props: { class?: string }) {
  const c = chartColors;
  const summary = () => mongoState.result?.summary;
  return (
    <ChartCard
      testId="mongo-duration-chart"
      class={props.class}
      title="Duration distribution"
      meta={summary() ? `${formatNum(summary()?.slowQueryCount ?? 0)} slow queries` : undefined}
    >
      <LatencyHistogram
        bins={mongoState.result?.durationBins ?? []}
        color={c().accent.mongo}
        unit="slow queries"
        height={232}
        markers={[
          { label: "p50", ms: summary()?.p50DurationMs },
          { label: "p95", ms: summary()?.p95DurationMs },
          { label: "p99", ms: summary()?.p99DurationMs },
        ]}
      />
    </ChartCard>
  );
}

const MAP_Y_WIDTH = 52;
const MAP_MARGIN = { ...CHART_MARGIN, right: 16, bottom: 14 };

/** Every query shape placed by how often it ran and how slow it was; area is total time. */
export function MongoPatternMap(props: { class?: string }) {
  const c = chartColors;
  const size = createSize();
  const [hover, setHover] = createSignal<number | null>(null);
  const patterns = () => mongoState.result?.patterns ?? EMPTY_PATTERNS;

  const top = createMemo(() =>
    patterns()
      .filter((p) => p.count > 0 && p.avgDurationMs > 0)
      .sort((a, b) => b.totalDurationMs - a.totalDurationMs)
      .slice(0, MAP_LIMIT),
  );

  const plot = () => ({
    left: MAP_Y_WIDTH,
    top: MAP_MARGIN.top,
    width: Math.max(0, size.width() - MAP_Y_WIDTH - MAP_MARGIN.right),
    height: Math.max(0, size.height() - MAP_MARGIN.top - X_AXIS_HEIGHT - MAP_MARGIN.bottom),
  });

  const geometry = createMemo(() => {
    const ranked = top();
    const box = plot();
    let minX = Infinity;
    let maxX = 0;
    let minY = Infinity;
    let maxY = 0;
    let maxTotal = 0;
    for (const p of ranked) {
      minX = Math.min(minX, p.count);
      maxX = Math.max(maxX, p.count);
      minY = Math.min(minY, p.avgDurationMs);
      maxY = Math.max(maxY, p.avgDurationMs);
      maxTotal = Math.max(maxTotal, p.totalDurationMs);
    }
    const scale = (min: number, max: number, from: number, span: number, flip: boolean) => {
      const lo = Math.log10(min / LOG_PAD);
      const hi = Math.log10(max * LOG_PAD);
      return (v: number) => {
        const f = (Math.log10(v) - lo) / (hi - lo || 1);
        return from + (flip ? 1 - f : f) * span;
      };
    };
    const x = scale(minX, maxX, box.left, box.width, false);
    const y = scale(minY, maxY, box.top, box.height, true);
    // Area grows with total time, from 40 to 560 px² (radius ≈ 3.6 to 13.3 px).
    const points = ranked.map((p, i) => ({
      i,
      p,
      cx: x(p.count),
      cy: y(p.avgDurationMs),
      r: Math.sqrt((40 + (maxTotal > 0 ? p.totalDurationMs / maxTotal : 0) * 520) / Math.PI),
    }));
    return {
      xTicks: ranked.length > 0 ? logTicks(minX, maxX).map((v) => ({ v, at: x(v) })) : [],
      yTicks: ranked.length > 0 ? logTicks(minY, maxY).map((v) => ({ v, at: y(v) })) : [],
      // Largest first so small points stay on top and remain hoverable.
      points,
    };
  });

  const active = () => {
    const i = hover();
    return i == null ? undefined : geometry().points[i];
  };

  const pick = (e: Event) => {
    const target = e.target;
    if (!(target instanceof SVGCircleElement)) return setHover(null);
    setHover(Number(target.dataset.i));
  };

  return (
    <ChartCard
      testId="mongo-pattern-map"
      class={props.class}
      title="Query shapes"
      meta={
        patterns().length > top().length
          ? `top ${formatNum(top().length)} of ${formatNum(patterns().length)} · size = total time`
          : `${formatNum(top().length)} · size = total time`
      }
      controls={
        <ChartLegend
          items={[
            { label: "Indexed", color: c().indexed },
            { label: "COLLSCAN", color: c().collscan },
          ]}
        />
      }
    >
      <Show
        when={top().length > 0}
        fallback={<ChartEmpty height={300}>No query shapes match the filters.</ChartEmpty>}
      >
        <div class="relative flex-1" style={{ "min-height": "300px" }}>
          <div ref={size.ref} class="absolute inset-0" onPointerLeave={() => setHover(null)}>
            <Show when={size.width() > 0 && size.height() > 0}>
              <svg
                width={size.width()}
                height={size.height()}
                class="block overflow-visible"
                role="img"
                aria-label="Query shapes by executions and average duration"
                onPointerMove={pick}
                onClick={(e) => {
                  const target = e.target;
                  if (!(target instanceof SVGCircleElement)) return;
                  const point = geometry().points[Number(target.dataset.i)];
                  if (point) openPattern(point.p);
                }}
              >
                <For each={geometry().xTicks}>
                  {(tick) => (
                    <>
                      <line
                        x1={tick.at}
                        x2={tick.at}
                        y1={plot().top}
                        y2={plot().top + plot().height}
                        stroke={c().grid}
                      />
                      <text
                        x={tick.at}
                        y={plot().top + plot().height + 6}
                        dy="0.71em"
                        text-anchor="middle"
                        font-size="11"
                        fill={c().tick}
                      >
                        {formatCompact(tick.v)}
                      </text>
                    </>
                  )}
                </For>
                <For each={geometry().yTicks}>
                  {(tick) => (
                    <>
                      <line
                        x1={plot().left}
                        x2={plot().left + plot().width}
                        y1={tick.at}
                        y2={tick.at}
                        stroke={c().grid}
                      />
                      <text
                        x={plot().left - 8}
                        y={tick.at}
                        dy="0.32em"
                        text-anchor="end"
                        font-size="11"
                        fill={c().tick}
                      >
                        {formatMsTick(tick.v)}
                      </text>
                    </>
                  )}
                </For>
                <line
                  x1={plot().left}
                  x2={plot().left + plot().width}
                  y1={plot().top + plot().height}
                  y2={plot().top + plot().height}
                  stroke={c().axis}
                />
                <text
                  x={plot().left + plot().width}
                  y={size.height() - 2}
                  text-anchor="end"
                  font-size="11"
                  fill={c().tick}
                >
                  Executions (log)
                </text>
                <text
                  transform={`translate(10 ${plot().top + plot().height / 2}) rotate(-90)`}
                  text-anchor="middle"
                  font-size="11"
                  fill={c().tick}
                >
                  Avg duration (log)
                </text>
                <Show when={active()}>
                  {(point) => (
                    <>
                      <line
                        x1={point().cx}
                        x2={point().cx}
                        y1={plot().top}
                        y2={plot().top + plot().height}
                        stroke={c().axis}
                      />
                      <line
                        x1={plot().left}
                        x2={plot().left + plot().width}
                        y1={point().cy}
                        y2={point().cy}
                        stroke={c().axis}
                      />
                    </>
                  )}
                </Show>
                <g
                  fill-opacity="0.7"
                  stroke={c().surface}
                  stroke-width="1.5"
                  class="cursor-pointer"
                >
                  <For each={geometry().points}>
                    {(point) => (
                      <circle
                        data-i={point.i}
                        cx={point.cx}
                        cy={point.cy}
                        r={point.r}
                        fill={point.p.isCollscan ? c().collscan : c().indexed}
                      />
                    )}
                  </For>
                </g>
              </svg>
              <Show when={active()}>
                {(point) => {
                  const p = () => point().p;
                  return (
                    <FloatingTooltip
                      x={point().cx}
                      y={Math.max(0, point().cy - 60)}
                      width={size.width()}
                    >
                      <TooltipCard
                        title={
                          <span class="font-mono-data">
                            {p().op} {p().ns}
                          </span>
                        }
                        rows={[
                          {
                            name: p().isCollscan ? "COLLSCAN" : p().planSummary || "indexed",
                            value: formatDuration(p().totalDurationMs),
                            color: p().isCollscan ? c().collscan : c().indexed,
                          },
                          { name: "executions", value: formatNum(p().count) },
                          { name: "avg", value: formatMs(p().avgDurationMs) },
                          { name: "p95", value: formatMs(p().p95DurationMs) },
                          { name: "examined / returned", value: formatRatio(p().scanRatio) },
                        ]}
                      />
                    </FloatingTooltip>
                  );
                }}
              </Show>
            </Show>
          </div>
        </div>
      </Show>
    </ChartCard>
  );
}

type CostBy = "collections" | "operations" | "users";

/** Where slow-query time goes: by collection, operation, or user. */
export function MongoTimeCost(props: { class?: string }) {
  const c = chartColors;
  const [by, setBy] = createSignal<CostBy>("collections");
  const users = () => mongoState.result?.users;
  const items = createMemo((): RankedItem[] => {
    type Row = { key: string; label: string; total: number; count: number; collscan: number };
    const result = mongoState.result;
    let rows: Row[] = [];
    if (by() === "collections") {
      rows = (result?.collections ?? []).map((x) => ({
        key: x.ns,
        label: x.ns,
        total: x.totalDurationMs,
        count: x.queryCount,
        collscan: x.collscanCount,
      }));
    } else if (by() === "operations") {
      const map = new Map<string, Row>();
      for (const p of result?.patterns ?? []) {
        const row = map.get(p.op) ?? { key: p.op, label: p.op, total: 0, count: 0, collscan: 0 };
        row.total += p.totalDurationMs;
        row.count += p.count;
        row.collscan += p.collscanCount;
        map.set(p.op, row);
      }
      rows = [...map.values()];
    } else {
      rows = (result?.users ?? []).map((u) => ({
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
          <span class="min-w-0 truncate font-mono-data text-[12px] text-slate-800 [direction:rtl] dark:text-slate-200">
            <bdi>{r.label}</bdi>
          </span>
        ),
        display: share(r.total, grand),
        detail: `${formatDuration(r.total)} · ${formatNum(r.count)} queries${
          r.collscan > 0 ? ` · ${share(r.collscan, r.count)} COLLSCAN` : ""
        }`,
      }));
  });

  return (
    <ChartCard
      testId="mongo-time-cost"
      class={props.class}
      title="Where time goes"
      controls={
        <ChartTabs
          label="Group time by"
          mode="mongo"
          value={by()}
          onChange={setBy}
          options={[
            { value: "collections", label: "Collections" },
            { value: "operations", label: "Operations" },
            ...((users()?.length ?? 0) > 0 ? [{ value: "users" as const, label: "Users" }] : []),
          ]}
        />
      }
    >
      <Show
        when={items().length > 0}
        fallback={<ChartEmpty height={300}>Nothing matches the filters.</ChartEmpty>}
      >
        <RankedBars items={items()} color={c().accent.mongo} />
      </Show>
    </ChartCard>
  );
}

export function MongoCharts() {
  return (
    <div class="flex flex-col gap-3">
      <div class="grid gap-3 xl:grid-cols-3">
        <MongoTimelineChart class="xl:col-span-2" />
        <MongoDurationChart />
      </div>
      <div class="grid gap-3 xl:grid-cols-3">
        <MongoPatternMap class="xl:col-span-2" />
        <MongoTimeCost />
      </div>
    </div>
  );
}
