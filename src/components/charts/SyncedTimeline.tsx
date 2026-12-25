import { formatShare } from "../../preferences/numbers";
import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import { ariaBool } from "../../utils/aria";
import { cn } from "../../utils/cn";
import {
  CHART_MARGIN,
  chartColors,
  FloatingTooltip,
  HOVER_MOTION,
  TooltipCard,
  X_AXIS_HEIGHT,
  type TooltipRow,
} from "./kit";
import {
  areaPath,
  band,
  barsPath,
  createSize,
  labelIndices,
  linePath,
  niceTicks,
  textWidth,
} from "./svg";
import {
  DAY_MS,
  HOUR_MS,
  timeTick,
  timeTitle,
  type Granularity,
} from "../../preferences/timeBuckets";

type TimelineSeries = {
  key: string;
  label: string;
  color: string;
  /** Draw the line dashed (an outlier series such as p99, kept apart from the others). */
  dashed?: boolean;
};

export type TimelinePanel = {
  id: string;
  label: string;
  /** Leads the legend in place of `label`, where the card's title already says it. */
  legend?: string;
  kind: "stack" | "lines" | "area";
  series: TimelineSeries[];
  /** Tooltip and legend value. */
  format: (value: number) => string;
  /**
   * Y-axis tick; `top` is the axis's highest tick and `unit` the divisor from `axisUnit`
   * (1 without one), so every tick can share one unit.
   */
  tick: (value: number, top: number, unit: number) => string;
  /** Divisor to lay the axis out in (1024² for MB), so ticks are round in that unit. */
  axisUnit?: (max: number) => number;
  height: number;
  /**
   * A stack's legend leads with the range total; its tooltip with the column total. Without one
   * the series are different things, so neither shows shares.
   */
  totalLabel?: string;
  /**
   * "log" for latency lines: p50, p95 and p99 often sit orders of magnitude apart, and on a
   * linear axis the outliers flatten everything else against zero.
   */
  scale?: "log";
};

export type TimelinePoint = { t: number } & { [key: string]: number | null };

type Rect = { x: number; y: number; w: number; h: number };

/** Minimum Y-axis gutter; widens automatically when formatted ticks need more room. */
const Y_WIDTH = 52;
const BAR_GAP = 0.12;
const MAX_BAR = 24;
const BAR_RADIUS = 4;

const seriesId = (panel: TimelinePanel, s: TimelineSeries) => `${panel.id}:${s.key}`;

/** Smallest value a log axis shows (ms): below it lines rest on the axis floor. */
const LOG_FLOOR = 1;

type PanelScale = {
  series: TimelineSeries[];
  ticks: number[];
  top: number;
  unit: number;
  y: (v: number) => number;
};

function computePanelScale(
  panel: TimelinePanel,
  data: TimelinePoint[],
  hidden: ReadonlySet<string>,
): PanelScale {
  const series = panel.series.filter((s) => !hidden.has(seriesId(panel, s)));
  let max = 0;
  for (const point of data) {
    if (panel.kind === "stack") {
      let sum = 0;
      for (const s of series) sum += point[s.key] ?? 0;
      if (sum > max) max = sum;
    } else {
      for (const s of series) {
        const v = point[s.key];
        if (v != null && v > max) max = v;
      }
    }
  }
  const h = panel.height - CHART_MARGIN.top - CHART_MARGIN.bottom;
  const unit = panel.axisUnit?.(max) ?? 1;
  let ticks: number[];
  let y: (v: number) => number;
  if (panel.scale === "log" && panel.kind !== "stack" && max > LOG_FLOOR) {
    let min = max;
    for (const point of data)
      for (const s of series) {
        const v = point[s.key];
        if (v != null && v >= LOG_FLOOR && v < min) min = v;
      }
    const lo = 10 ** Math.floor(Math.log10(min));
    const hi = Math.max(lo * 10, 10 ** Math.ceil(Math.log10(max)));
    const span = Math.log10(hi) - Math.log10(lo);
    ticks = logTicks(lo, hi);
    y = (v: number) =>
      CHART_MARGIN.top + h - ((Math.log10(Math.max(v, lo)) - Math.log10(lo)) / span) * h;
  } else {
    ticks = unit === 1 ? niceTicks(max, 4) : niceTicks(max / unit, 4, false).map((t) => t * unit);
    const linearTop = ticks[ticks.length - 1]!;
    y = (v: number) => CHART_MARGIN.top + h - (v / linearTop) * h;
  }
  const top = ticks[ticks.length - 1]!;
  return { series, ticks, top, unit, y };
}

/** Log axis ticks: powers of ten, with 2 and 5 between them when it spans under 3 decades. */
function logTicks(lo: number, hi: number): number[] {
  const from = Math.round(Math.log10(lo));
  const to = Math.round(Math.log10(hi));
  const steps = to - from < 3 ? [1, 2, 5] : [1];
  const ticks: number[] = [];
  for (let e = from; e <= to; e++)
    for (const m of steps) {
      const v = Number((m * 10 ** e).toPrecision(6));
      if (v <= hi) ticks.push(v);
    }
  return ticks;
}

/**
 * Small multiples over one time axis: each panel has its own y scale. The legend above a
 * panel never changes while hovering (no layout shift); the hovered period's values show in
 * one card beside the crosshair. Clicking a series hides it and rescales its panel; arrow
 * keys step through periods when the chart has focus.
 */
export function SyncedTimeline(props: {
  data: TimelinePoint[];
  granularity: Granularity;
  /** Milliseconds per point, when it is less than the hour. */
  step?: number | undefined;
  multiDay: boolean;
  panels: TimelinePanel[];
  /** Tooltip title for a point; defaults to its date and time. */
  titleFor?: ((t: number) => string) | undefined;
}) {
  const size = createSize();
  const [hover, setHover] = createSignal<number | null>(null);
  const [hidden, setHidden] = createSignal<ReadonlySet<string>>(new Set());
  // New data rebuilds a panel without a fade; only another measure in its place fades in.
  const shownIds: string[] = [];
  const isSwap = (id: string, index: number) => {
    const last = shownIds[index];
    shownIds[index] = id;
    return last !== undefined && last !== id;
  };
  const scales = createMemo(() =>
    props.panels.map((panel) => computePanelScale(panel, props.data, hidden())),
  );
  const yWidth = createMemo(() => {
    let widest = 0;
    props.panels.forEach((panel, i) => {
      const s = scales()[i]!;
      for (const v of s.ticks) widest = Math.max(widest, textWidth(panel.tick(v, s.top, s.unit)));
    });
    return Math.max(Y_WIDTH, Math.ceil(widest) + 12);
  });
  const plotWidth = () => Math.max(0, size.width() - yWidth() - CHART_MARGIN.right);
  const slots = createMemo(() => band(props.data.length, plotWidth(), BAR_GAP, MAX_BAR));
  const title = () => {
    const i = hover();
    const point = i == null ? undefined : props.data[i];
    if (!point) return "";
    return props.titleFor
      ? props.titleFor(point.t)
      : timeTitle(point.t, props.granularity, props.step);
  };

  const toggle = (panel: TimelinePanel, s: TimelineSeries) => {
    const id = seriesId(panel, s);
    // Functional updates: Solid 2 makes a write readable only after the next flush.
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      // Keep at least one series per panel on screen.
      else if (panel.series.some((o) => o !== s && !next.has(seriesId(panel, o)))) next.add(id);
      return next;
    });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const last = props.data.length - 1;
    if (last < 0) return;
    let step: (i: number | null) => number | null;
    if (e.key === "ArrowRight") step = (i) => (i == null ? 0 : Math.min(last, i + 1));
    else if (e.key === "ArrowLeft") step = (i) => (i == null ? last : Math.max(0, i - 1));
    else if (e.key === "Home") step = () => 0;
    else if (e.key === "End") step = () => last;
    else if (e.key === "Escape") step = () => null;
    else return;
    e.preventDefault();
    setHover(step);
  };

  return (
    <div
      ref={size.ref}
      tabindex="0"
      role="group"
      aria-label={`${props.panels.map((p) => p.label).join(", ")} over time`}
      class="flex flex-col gap-2 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-blue-500/60"
      onPointerLeave={() => setHover(null)}
      onKeyDown={onKeyDown}
      onFocusOut={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget instanceof Node ? e.relatedTarget : null))
          setHover(null);
      }}
    >
      <For each={props.panels} keyed={(panel) => panel.id}>
        {(panel, index) => (
          <PanelView
            panel={panel()}
            data={props.data}
            last={index() === props.panels.length - 1}
            fade={untrack(() => isSwap(panel().id, index()))}
            width={size.width()}
            yWidth={yWidth()}
            plotWidth={plotWidth()}
            scale={scales()[index()]!}
            slots={slots()}
            hover={hover()}
            title={title()}
            hidden={hidden()}
            onHover={setHover}
            onToggle={(s) => toggle(panel(), s)}
            granularity={props.granularity}
            step={props.step}
            multiDay={props.multiDay}
          />
        )}
      </For>
    </div>
  );
}

function PanelView(props: {
  panel: TimelinePanel;
  data: TimelinePoint[];
  last: boolean;
  fade: boolean;
  width: number;
  yWidth: number;
  plotWidth: number;
  scale: PanelScale;
  slots: ReturnType<typeof band>;
  hover: number | null;
  title: string;
  hidden: ReadonlySet<string>;
  onHover: (index: number | null) => void;
  onToggle: (series: TimelineSeries) => void;
  granularity: Granularity;
  step: number | undefined;
  multiDay: boolean;
}) {
  const c = chartColors;
  const plotHeight = () => props.panel.height - CHART_MARGIN.top - CHART_MARGIN.bottom;
  const bottom = () => CHART_MARGIN.top + plotHeight();
  const isBars = () => props.panel.kind === "stack";
  const visible = (s: TimelineSeries) => !props.hidden.has(seriesId(props.panel, s));

  const geometry = createMemo(() => {
    const { panel, data, slots, yWidth } = props;
    const { series, ticks, top, unit, y } = props.scale;
    const xs = data.map((_, i) => yWidth + slots.center(i));
    // Bars: one rect per series per column, the column's top segment rounded.
    const rects: (Rect | null)[][] = [];
    const topSeries: number[] = [];
    let paths: string[];
    let fills: string[] = [];
    if (panel.kind === "stack") {
      for (const point of data) {
        let k = series.length - 1;
        while (k >= 0 && (point[series[k]!.key] ?? 0) <= 0) k--;
        topSeries.push(k);
      }
      const base = new Float64Array(data.length);
      paths = series.map((s, k) => {
        const row: (Rect | null)[] = [];
        const square: Rect[] = [];
        const rounded: Rect[] = [];
        for (let i = 0; i < data.length; i++) {
          const v = data[i]![s.key] ?? 0;
          const y0 = base[i]!;
          base[i] = y0 + v;
          if (v <= 0) {
            row.push(null);
            continue;
          }
          const yTop = y(y0 + v);
          const rect = { x: yWidth + slots.x(i), y: yTop, w: slots.bar, h: y(y0) - yTop };
          row.push(rect);
          (topSeries[i] === k ? rounded : square).push(rect);
        }
        rects.push(row);
        return barsPath(square, 0) + barsPath(rounded, BAR_RADIUS);
      });
    } else {
      const ys = series.map((s) => data.map((p) => (p[s.key] == null ? null : y(p[s.key]!))));
      paths = ys.map((col) => linePath(xs, col));
      if (panel.kind === "area") fills = ys.map((col) => areaPath(xs, col, bottom()));
    }
    return { series, ticks, top, unit, y, xs, rects, topSeries, paths, fills };
  });

  /** The hovered column, drawn over the dimmed bars at full strength. */
  const hoverBars = createMemo(() => {
    const i = props.hover;
    if (i == null || !isBars()) return [];
    const g = geometry();
    return g.series.map((s, k) => {
      const rect = g.rects[k]?.[i];
      return {
        color: s.color,
        d: rect ? barsPath([rect], g.topSeries[i] === k ? BAR_RADIUS : 0) : "",
      };
    });
  });

  const point = () => (props.hover == null ? undefined : props.data[props.hover]);

  /** A stack's totals over the whole range, shown in its legend; they never change on hover. */
  const totals = createMemo(() => {
    const values = new Map<string, number>();
    let total = 0;
    if (props.panel.kind === "stack")
      for (const s of props.panel.series) {
        let sum = 0;
        for (const q of props.data) sum += q[s.key] ?? 0;
        values.set(s.key, sum);
        total += sum;
      }
    return { values, total };
  });

  /** The hovered period's values, listed in the order they appear on the chart, top first. */
  const tip = createMemo(() => {
    const p = point();
    if (!p) return null;
    const panel = props.panel;
    const kind = isBars() ? ("bar" as const) : ("line" as const);
    const shown = geometry().series;
    let rows: TooltipRow[];
    if (isBars()) {
      let total = 0;
      for (const s of panel.series) total += p[s.key] ?? 0;
      rows = [...shown].reverse().map((s) => {
        const v = p[s.key] ?? 0;
        const first = s === panel.series[0];
        return {
          name:
            first || total === 0 || !panel.totalLabel
              ? s.label
              : `${s.label} · ${formatShare(v, total)}`,
          value: panel.format(v),
          color: s.color,
          kind,
        };
      });
      if (panel.totalLabel && panel.series.length > 1)
        rows.unshift({ name: panel.totalLabel, value: panel.format(total) });
    } else {
      rows = [...shown]
        .sort((a, b) => (p[b.key] ?? -1) - (p[a.key] ?? -1))
        .map((s) => {
          const v = p[s.key];
          return {
            name: s.label,
            value: v == null ? "—" : panel.format(v),
            color: s.color,
            kind,
          };
        });
    }
    return { x: geometry().xs[props.hover!] ?? 0, rows };
  });

  const xLabels = createMemo(() => {
    if (!props.last) return [];
    const tick = timeTick(props.granularity, props.multiDay);
    const data = props.data;
    const unit = props.granularity === "day" ? DAY_MS : (props.step ?? HOUR_MS);
    const indices = labelIndices(
      data.length,
      props.slots.step,
      (i) => textWidth(tick(data[i]!.t)),
      28,
      (i, every) => Math.round(data[i]!.t / unit) % every === 0,
    );
    return indices.map((i) => ({
      x: props.yWidth + props.slots.center(i),
      text: tick(data[i]!.t),
    }));
  });

  const move = (e: PointerEvent & { currentTarget: SVGRectElement }) => {
    const box = e.currentTarget.getBoundingClientRect();
    props.onHover(props.slots.index(e.clientX - box.left));
  };

  const svgHeight = () => props.panel.height + (props.last ? X_AXIS_HEIGHT : 0);

  return (
    <div data-testid={`timeline-${props.panel.id}`} class={props.fade ? "animate-fade" : undefined}>
      <div class="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1 pr-1 pl-1.5 text-xs">
        <span class="font-semibold text-slate-700 dark:text-slate-200">
          {props.panel.legend ?? props.panel.label}
        </span>
        <Show when={isBars() && props.panel.totalLabel}>
          <span class="mr-1 font-mono-data font-semibold text-slate-900 tabular-nums dark:text-slate-100">
            {props.panel.format(totals().total)}
          </span>
        </Show>
        {/* The total already says what a lone bar series shows. */}
        <For
          each={
            isBars() && props.panel.totalLabel && props.panel.series.length === 1
              ? []
              : props.panel.series
          }
          keyed={(s) => s.key}
        >
          {(s, k) => {
            const value = () => totals().values.get(s().key) ?? 0;
            const shown = () => visible(s());
            return (
              <button
                type="button"
                aria-pressed={ariaBool(shown())}
                title={shown() ? `Hide ${s().label}` : `Show ${s().label}`}
                onClick={() => props.onToggle(s())}
                class={cn(
                  "flex items-center gap-1.5 rounded-md px-1 py-0.5 transition hover:bg-slate-100 dark:hover:bg-slate-800",
                  !shown() && "opacity-45",
                )}
              >
                <Show
                  when={isBars()}
                  fallback={
                    <svg width="18" height="6" aria-hidden="true" class="shrink-0">
                      <line
                        x1="1"
                        x2="17"
                        y1="3"
                        y2="3"
                        stroke={s().color}
                        stroke-width="2.5"
                        stroke-linecap="round"
                        stroke-dasharray={s().dashed ? "4 3" : undefined}
                      />
                    </svg>
                  }
                >
                  <span class="size-2 shrink-0 rounded-sm" style={{ background: s().color }} />
                </Show>
                <span
                  class={cn(
                    "text-slate-600 dark:text-slate-300",
                    !shown() && "line-through decoration-slate-400",
                  )}
                >
                  {s().label}
                </span>
                <Show when={isBars()}>
                  <span class="font-mono-data font-semibold text-slate-900 tabular-nums dark:text-slate-100">
                    {props.panel.format(value())}
                  </span>
                  <Show when={props.panel.totalLabel && k() > 0 && totals().total > 0}>
                    <span class="text-slate-500 tabular-nums dark:text-slate-400">
                      {formatShare(value(), totals().total)}
                    </span>
                  </Show>
                </Show>
              </button>
            );
          }}
        </For>
      </div>
      <div class="relative" style={{ height: `${svgHeight()}px` }}>
        <Show when={props.width > 0}>
          <svg
            width={props.width}
            height={svgHeight()}
            class="block overflow-visible"
            aria-hidden="true"
          >
            <For each={geometry().ticks}>
              {(v) => (
                <>
                  <line
                    x1={props.yWidth}
                    x2={props.yWidth + props.plotWidth}
                    y1={geometry().y(v)}
                    y2={geometry().y(v)}
                    stroke={c().grid}
                  />
                  <text
                    x={props.yWidth - 8}
                    y={geometry().y(v)}
                    dy="0.32em"
                    text-anchor="end"
                    font-size="11"
                    fill={c().tick}
                  >
                    {props.panel.tick(v, geometry().top, geometry().unit)}
                  </text>
                </>
              )}
            </For>
            <Show when={!isBars() && props.hover != null}>
              <line
                x1={0}
                x2={0}
                y1={CHART_MARGIN.top}
                y2={bottom()}
                stroke={c().axis}
                class={HOVER_MOTION}
                style={{ transform: `translateX(${geometry().xs[props.hover!] ?? 0}px)` }}
              />
            </Show>
            <For each={geometry().series} keyed={(s) => s.key}>
              {(s, k) => (
                <Show
                  when={isBars()}
                  fallback={
                    <>
                      <Show when={props.panel.kind === "area"}>
                        <path d={geometry().fills[k()]} fill={s().color} fill-opacity="0.1" />
                      </Show>
                      <path
                        d={geometry().paths[k()]}
                        fill="none"
                        stroke={s().color}
                        stroke-width="2"
                        stroke-dasharray={s().dashed ? "6 4" : undefined}
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                      <Show when={props.data.length <= 2}>
                        <For each={props.data} keyed={false}>
                          {(p, i) => (
                            <Show when={p()[s().key] != null}>
                              <circle
                                cx={geometry().xs[i]}
                                cy={geometry().y(p()[s().key] ?? 0)}
                                r="4"
                                fill={s().color}
                                stroke={c().surface}
                                stroke-width="2"
                              />
                            </Show>
                          )}
                        </For>
                      </Show>
                    </>
                  }
                >
                  <path
                    d={geometry().paths[k()]}
                    fill={s().color}
                    opacity={props.hover == null ? 1 : 0.35}
                  />
                </Show>
              )}
            </For>
            <For each={hoverBars()} keyed={false}>
              {(bar) => <path d={bar().d} fill={bar().color} />}
            </For>
            <Show when={!isBars() && point()}>
              {(p) => (
                <For each={geometry().series} keyed={(s) => s.key}>
                  {(s) => (
                    <Show when={p()[s().key] != null}>
                      <circle
                        cx={0}
                        cy={0}
                        r="4"
                        fill={s().color}
                        stroke={c().surface}
                        stroke-width="2"
                        class={HOVER_MOTION}
                        style={{
                          transform: `translate(${geometry().xs[props.hover!] ?? 0}px, ${geometry().y(p()[s().key] ?? 0)}px)`,
                        }}
                      />
                    </Show>
                  )}
                </For>
              )}
            </Show>
            <Show when={props.last}>
              <line
                x1={props.yWidth}
                x2={props.yWidth + props.plotWidth}
                y1={bottom()}
                y2={bottom()}
                stroke={c().axis}
              />
              <For each={xLabels()} keyed={false}>
                {(label) => (
                  <text
                    x={label().x}
                    y={bottom() + 6}
                    dy="0.71em"
                    text-anchor="middle"
                    font-size="11"
                    fill={c().tick}
                  >
                    {label().text}
                  </text>
                )}
              </For>
            </Show>
            <rect
              x={props.yWidth}
              y={CHART_MARGIN.top}
              width={props.plotWidth}
              height={plotHeight()}
              fill="transparent"
              onPointerMove={move}
              onPointerDown={move}
            />
          </svg>
          <Show when={tip()}>
            {(t) => (
              <FloatingTooltip x={t().x} y={CHART_MARGIN.top} width={props.width}>
                <TooltipCard title={props.title} rows={t().rows} />
              </FloatingTooltip>
            )}
          </Show>
        </Show>
      </div>
    </div>
  );
}
