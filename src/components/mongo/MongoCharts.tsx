import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { formatReads } from "../../mongo/describe";
import type {
  MongoActivityHour,
  MongoMetrics,
  MongoShape,
  MongoTimeBucket,
} from "../../mongo/types";
import { mongoState, mongoStore, collectionLabel } from "../../store/mongoStore";
import {
  decimal,
  formatCompact,
  formatCountAxisTick,
  formatDuration,
  formatMs,
  formatMsTick,
  formatNum,
} from "../../preferences/numbers";
import { cn } from "../../utils/cn";
import {
  CHART_MARGIN,
  ChartCard,
  ChartEmpty,
  ChartLegend,
  ChartTabs,
  chartColors,
  FloatingTooltip,
  TabbedCard,
  TooltipCard,
  X_AXIS_HEIGHT,
} from "../charts/kit";
import { LatencyHistogram } from "../charts/Histogram";
import { SyncedTimeline, type TimelinePanel, type TimelinePoint } from "../charts/SyncedTimeline";
import { createSize, textWidth } from "../charts/svg";
import {
  DAY_MS,
  defaultGranularity,
  fillGaps,
  HOUR_MS,
  MAX_HOURLY_SPAN,
  type Granularity,
} from "../../preferences/timeBuckets";

const EMPTY_TIMELINE: MongoTimeBucket[] = [];
const EMPTY_SHAPES: MongoShape[] = [];
const MAP_LIMIT = 300;
/** Log axes leave this factor of room around the outermost points. */
const LOG_PAD = 1.6;

const { select } = mongoStore.getState();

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

function toPoint(b: MongoTimeBucket): TimelinePoint {
  return {
    t: b.t,
    other: b.count - b.collscans,
    collscan: b.collscans,
    total: b.totalMs,
    p50: b.p50Ms,
    p95: b.p95Ms,
    max: b.maxMs,
  };
}

const emptyPoint = (t: number): TimelinePoint => ({
  t,
  other: 0,
  collscan: 0,
  total: 0,
  p50: null,
  p95: null,
  max: null,
});

/** Milliseconds on an axis that reaches hours: one unit for the whole axis. */
const DURATION_UNITS = [
  { ms: 3_600_000, name: "h" },
  { ms: 60_000, name: "m" },
  { ms: 1000, name: "s" },
];
const durationUnit = (max: number) => DURATION_UNITS.find(({ ms }) => max >= ms)?.ms ?? 1;
const durationTick = (value: number, _top: number, unit: number) =>
  value === 0
    ? "0"
    : `${decimal(Number((value / unit).toFixed(2)))}${DURATION_UNITS.find(({ ms }) => ms === unit)?.name ?? "ms"}`;

/** Hours or days for the time from `first` up to `last`, and the choice where both work. */
function createInterval(first: () => number, last: () => number) {
  const canHourly = () => last() - first() <= MAX_HOURLY_SPAN;
  const multiDay = () => Math.floor(first() / DAY_MS) < Math.floor((last() - 1) / DAY_MS);
  const [picked, setPicked] = createSignal<Granularity | null>(null);
  const granularity = (): Granularity =>
    !canHourly() ? "day" : (picked() ?? defaultGranularity(first(), last()));
  /** Every period of the whole time, so a chart's axis does not shrink to its own points. */
  const fill = <T extends { t: number }>(points: T[], empty: (t: number) => T): T[] => {
    const step = granularity() === "day" ? DAY_MS : HOUR_MS;
    const from = Math.floor(first() / step) * step;
    const to = Math.floor((last() - 1) / step) * step;
    if (points.length > 0 && points[0]!.t > from) points.unshift(empty(from));
    if (points.length > 0 && points[points.length - 1]!.t < to) points.push(empty(to));
    return fillGaps(points, step, empty);
  };
  const control = () =>
    canHourly() && multiDay() ? (
      <ChartTabs
        label="Interval"
        kind="mongo"
        value={granularity()}
        onChange={setPicked}
        options={[
          { value: "hour", label: "Hourly" },
          { value: "day", label: "Daily" },
        ]}
      />
    ) : undefined;
  return { granularity, multiDay, fill, control };
}

/** The colour of each kind of activity, in the order a chart stacks them. */
export const activityColors = () => {
  const c = chartColors();
  return {
    query: c.accent.mongo,
    login: c.indexed,
    denied: c.warn,
    change: c.accent.nginx,
    failedLogin: c.error,
  };
};

const emptyHour = (t: number): MongoActivityHour => ({
  t,
  queries: 0,
  logins: 0,
  denied: 0,
  changes: 0,
  failedLogins: 0,
});

/** What one user did over the log's whole time; kinds that never happened are left out. */
export function MongoActivityChart(props: { hourly: readonly MongoActivityHour[] }) {
  const span = () => mongoState.result?.span ?? { from: 0, to: 0 };
  const { granularity, multiDay, fill, control } = createInterval(
    () => span().from,
    () => span().to + 1,
  );
  const data = createMemo(() => {
    if (granularity() === "hour") return fill([...props.hourly], emptyHour);
    const days: MongoActivityHour[] = [];
    for (const hour of props.hourly) {
      const t = Math.floor(hour.t / DAY_MS) * DAY_MS;
      let day = days.at(-1);
      if (day?.t !== t) days.push((day = emptyHour(t)));
      day.queries += hour.queries;
      day.logins += hour.logins;
      day.denied += hour.denied;
      day.changes += hour.changes;
      day.failedLogins += hour.failedLogins;
    }
    return fill(days, emptyHour);
  });
  const panels = createMemo((): TimelinePanel[] => {
    const c = activityColors();
    const series = [
      { key: "queries", label: "Slow queries", color: c.query },
      { key: "logins", label: "Logins", color: c.login },
      { key: "denied", label: "Denied", color: c.denied },
      { key: "changes", label: "Changes", color: c.change },
      { key: "failedLogins", label: "Failed logins", color: c.failedLogin },
    ] as const;
    return [
      {
        id: "activity",
        label: "Activity",
        kind: "stack",
        height: 160,
        format: formatNum,
        tick: formatCountAxisTick,
        series: series.filter(({ key }) => props.hourly.some((hour) => hour[key] > 0)),
      },
    ];
  });
  return (
    <ChartCard
      testId="mongo-user-activity"
      class="shrink-0"
      title="Over time"
      meta={`per ${granularity()}`}
      controls={control()}
    >
      <SyncedTimeline
        data={data()}
        granularity={granularity()}
        multiDay={multiDay()}
        panels={panels()}
      />
    </ChartCard>
  );
}

type TimelineMetric = "queries" | "duration" | "total";

/**
 * Slow queries, their durations or their combined time over the log's whole time span. A
 * drawer passes its own buckets and keeps the dashboard's time axis.
 */
export function MongoTimeline(props: {
  hourly: readonly MongoTimeBucket[];
  daily: readonly MongoTimeBucket[];
  height?: number;
  class?: string | undefined;
  testId?: string;
}) {
  const c = chartColors;
  const height = () => props.height ?? 240;
  const span = () => mongoState.result?.hourly ?? EMPTY_TIMELINE;
  const first = () => span()[0]?.t ?? 0;
  const last = () => (span()[span().length - 1]?.t ?? 0) + HOUR_MS;
  const { granularity, multiDay, fill, control } = createInterval(first, last);
  const data = createMemo(() =>
    fill((granularity() === "day" ? props.daily : props.hourly).map(toPoint), emptyPoint),
  );
  // One chart at a time: counts and durations are never stacked together.
  const [view, setView] = createSignal<TimelineMetric>("queries");
  const panels = createMemo((): TimelinePanel[] => {
    const base = { id: view(), height: height() };
    switch (view()) {
      case "queries":
        return [
          {
            ...base,
            label: "Slow queries",
            kind: "stack",
            format: formatNum,
            tick: formatCountAxisTick,
            totalLabel: "slow queries",
            series: props.daily.some((day) => day.collscans > 0)
              ? [
                  { key: "other", label: "Other", color: c().accent.mongo },
                  { key: "collscan", label: "Collection scan", color: c().collscan },
                ]
              : [{ key: "other", label: "All queries", color: c().accent.mongo }],
          },
        ];
      case "duration":
        return [
          {
            ...base,
            label: "Duration",
            kind: "lines",
            format: formatMs,
            tick: formatMsTick,
            scale: "log",
            series: [
              { key: "p50", label: "p50", color: c().muted },
              { key: "p95", label: "p95", color: c().accent.mongo },
              { key: "max", label: "Max", color: c().warn, dashed: true },
            ],
          },
        ];
      case "total":
        return [
          {
            ...base,
            label: "Time in slow queries",
            kind: "stack",
            format: formatDuration,
            tick: durationTick,
            axisUnit: durationUnit,
            totalLabel: "total",
            series: [{ key: "total", label: "All queries", color: c().accent.mongo }],
          },
        ];
    }
  });
  return (
    <ChartCard
      testId={props.testId}
      class={cn("shrink-0", props.class)}
      title={
        <ChartTabs
          label="Timeline"
          kind="mongo"
          value={view()}
          onChange={setView}
          options={[
            { value: "queries", label: "Slow queries" },
            { value: "duration", label: "Duration" },
            { value: "total", label: "Total time" },
          ]}
        />
      }
      meta={`per ${granularity()}`}
      controls={control()}
    >
      <Show
        when={data().length > 0}
        fallback={
          <ChartEmpty height={height() + 20}>No timestamped slow queries match.</ChartEmpty>
        }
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

function MongoDurations(props: { bins: readonly number[]; summary: MongoMetrics }) {
  const c = chartColors;
  return (
    <ChartCard
      testId="mongo-duration-chart"
      title="Distribution"
      meta={`${formatNum(props.summary.count)} slow queries`}
    >
      <LatencyHistogram
        bins={props.bins}
        color={c().accent.mongo}
        unit="slow queries"
        height={232}
        markers={[
          { label: "p50", ms: props.summary.p50Ms },
          { label: "p95", ms: props.summary.p95Ms },
          { label: "p99", ms: props.summary.p99Ms },
        ]}
      />
    </ChartCard>
  );
}

/** The charts beside the query table: the load over time, then how durations spread. */
export function MongoChartPanel(props: { class?: string }) {
  const [tab, setTab] = createSignal<"durations" | "map">("durations");
  return (
    <Show when={mongoState.result}>
      {(result) => (
        <div class={cn("flex flex-col gap-3", props.class)}>
          <MongoTimeline
            testId="mongo-latency-chart"
            hourly={result().hourly}
            daily={result().daily}
          />
          <TabbedCard
            tabs={
              <ChartTabs
                label="Query charts"
                kind="mongo"
                value={tab()}
                onChange={setTab}
                options={[
                  { value: "durations", label: "Distribution" },
                  { value: "map", label: "Runs × duration" },
                ]}
              />
            }
          >
            <Switch>
              <Match when={tab() === "durations"}>
                <MongoDurations bins={result().durationBins} summary={result().summary} />
              </Match>
              <Match when={tab() === "map"}>
                <MongoShapeMap />
              </Match>
            </Switch>
          </TabbedCard>
        </div>
      )}
    </Show>
  );
}

const MAP_Y_WIDTH = 52;
const MAP_MARGIN = { ...CHART_MARGIN, right: 16, bottom: 14 };

/** Every query shape placed by how often it ran and how slow it was; area is total time. */
function MongoShapeMap() {
  const c = chartColors;
  const size = createSize();
  const [hover, setHover] = createSignal<number | null>(null);
  const shapes = () => mongoState.result?.shapes ?? EMPTY_SHAPES;

  const top = createMemo(() =>
    shapes()
      .filter((p) => p.count > 0 && p.p50Ms > 0)
      .sort((a, b) => b.totalMs - a.totalMs)
      .slice(0, MAP_LIMIT),
  );

  const bounds = createMemo(() => {
    const ranked = top();
    let minX = Infinity;
    let maxX = 0;
    let minY = Infinity;
    let maxY = 0;
    let maxTotal = 0;
    for (const p of ranked) {
      minX = Math.min(minX, p.count);
      maxX = Math.max(maxX, p.count);
      minY = Math.min(minY, p.p50Ms);
      maxY = Math.max(maxY, p.p50Ms);
      maxTotal = Math.max(maxTotal, p.totalMs);
    }
    return {
      ranked,
      minX,
      maxX,
      minY,
      maxY,
      maxTotal,
      xTickValues: ranked.length > 0 ? logTicks(minX, maxX) : [],
      yTickValues: ranked.length > 0 ? logTicks(minY, maxY) : [],
    };
  });

  const left = createMemo(() => {
    let widest = 0;
    for (const v of bounds().yTickValues) widest = Math.max(widest, textWidth(formatMsTick(v)));
    return Math.max(MAP_Y_WIDTH, Math.ceil(widest) + 24);
  });

  const plot = () => ({
    left: left(),
    top: MAP_MARGIN.top,
    width: Math.max(0, size.width() - left() - MAP_MARGIN.right),
    height: Math.max(0, size.height() - MAP_MARGIN.top - X_AXIS_HEIGHT - MAP_MARGIN.bottom),
  });

  const geometry = createMemo(() => {
    const { ranked, minX, maxX, minY, maxY, maxTotal, xTickValues, yTickValues } = bounds();
    const box = plot();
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
      cy: y(p.p50Ms),
      r: Math.sqrt((40 + (maxTotal > 0 ? p.totalMs / maxTotal : 0) * 520) / Math.PI),
    }));
    return {
      xTicks: xTickValues.map((v) => ({ v, at: x(v) })),
      yTicks: yTickValues.map((v) => ({ v, at: y(v) })),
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
      title="Runs × duration"
      meta={
        shapes().length > top().length
          ? `top ${formatNum(top().length)} of ${formatNum(shapes().length)} · size = total time`
          : `${formatNum(top().length)} · size = total time`
      }
      controls={
        <ChartLegend
          items={[
            { label: "Other", color: c().accent.mongo },
            { label: "Collection scan", color: c().collscan },
          ]}
        />
      }
    >
      <Show
        when={top().length > 0}
        fallback={<ChartEmpty height={252}>No queries match the filters.</ChartEmpty>}
      >
        <div class="relative flex-1" style={{ "min-height": "252px" }}>
          <div ref={size.ref} class="absolute inset-0" onPointerLeave={() => setHover(null)}>
            <Show when={size.width() > 0 && size.height() > 0}>
              <svg
                width={size.width()}
                height={size.height()}
                class="block overflow-visible"
                role="img"
                aria-label="Queries by number of runs and median duration"
                onPointerMove={pick}
                onClick={(e) => {
                  const target = e.target;
                  if (!(target instanceof SVGCircleElement)) return;
                  const point = geometry().points[Number(target.dataset.i)];
                  if (point) select({ kind: "shape", key: point.p.id });
                }}
              >
                <For each={geometry().xTicks} keyed={false}>
                  {(tick) => (
                    <>
                      <line
                        x1={tick().at}
                        x2={tick().at}
                        y1={plot().top}
                        y2={plot().top + plot().height}
                        stroke={c().grid}
                      />
                      <text
                        x={tick().at}
                        y={plot().top + plot().height + 6}
                        dy="0.71em"
                        text-anchor="middle"
                        font-size="11"
                        fill={c().tick}
                      >
                        {formatCompact(tick().v)}
                      </text>
                    </>
                  )}
                </For>
                <For each={geometry().yTicks} keyed={false}>
                  {(tick) => (
                    <>
                      <line
                        x1={plot().left}
                        x2={plot().left + plot().width}
                        y1={tick().at}
                        y2={tick().at}
                        stroke={c().grid}
                      />
                      <text
                        x={plot().left - 8}
                        y={tick().at}
                        dy="0.32em"
                        text-anchor="end"
                        font-size="11"
                        fill={c().tick}
                      >
                        {formatMsTick(tick().v)}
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
                  Runs (log)
                </text>
                <text
                  transform={`translate(10 ${plot().top + plot().height / 2}) rotate(-90)`}
                  text-anchor="middle"
                  font-size="11"
                  fill={c().tick}
                >
                  Median duration (log)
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
                  <For each={geometry().points} keyed={false}>
                    {(point) => (
                      <circle
                        data-i={point().i}
                        cx={point().cx}
                        cy={point().cy}
                        r={point().r}
                        fill={point().p.collscans > 0 ? c().collscan : c().accent.mongo}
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
                            {p().op} {collectionLabel(p().ns)}
                          </span>
                        }
                        rows={[
                          {
                            name: p().collscans > 0 ? "total, collection scan" : "total",
                            value: formatDuration(p().totalMs),
                            color: p().collscans > 0 ? c().collscan : c().accent.mongo,
                          },
                          { name: "runs", value: formatNum(p().count) },
                          { name: "p50", value: formatMs(p().p50Ms) },
                          { name: "p95", value: formatMs(p().p95Ms) },
                          { name: "documents read per result", value: formatReads(p()) },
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
