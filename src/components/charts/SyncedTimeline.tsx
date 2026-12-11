import { createMemo, createSignal, For, Show } from "solid-js";
import {
  CHART_MARGIN,
  ChartLegend,
  chartColors,
  FloatingTooltip,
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
import { DAY_MS, HOUR_MS, timeTick, timeTitle, type Granularity } from "./time";

export type TimelineSeries = { key: string; label: string; color: string };

export type TimelinePanel = {
  id: string;
  label: string;
  kind: "stack" | "lines" | "area";
  series: TimelineSeries[];
  /** Tooltip value. */
  format: (value: number) => string;
  /** Y-axis tick. */
  tick: (value: number) => string;
  height: number;
  /** Adds a total row to a stack's tooltip. */
  totalLabel?: string;
};

export type TimelinePoint = { t: number } & { [key: string]: number | null };

type Rect = { x: number; y: number; w: number; h: number };

const Y_WIDTH = 52;
const BAR_GAP = 0.12;
const MAX_BAR = 24;

/**
 * Small multiples over one time axis: each panel has its own y scale, and hovering any
 * panel shows every panel's values for that period.
 */
export function SyncedTimeline(props: {
  data: TimelinePoint[];
  granularity: Granularity;
  multiDay: boolean;
  panels: TimelinePanel[];
  /** Tooltip title for a point; defaults to its date and time. */
  titleFor?: ((t: number) => string) | undefined;
}) {
  const size = createSize();
  const [hover, setHover] = createSignal<number | null>(null);
  const plotWidth = () => Math.max(0, size.width() - Y_WIDTH - CHART_MARGIN.right);
  const slots = createMemo(() => band(props.data.length, plotWidth(), BAR_GAP, MAX_BAR));

  return (
    <div ref={size.ref} class="flex flex-col gap-1" onPointerLeave={() => setHover(null)}>
      <For each={props.panels}>
        {(panel, index) => (
          <PanelView
            panel={panel}
            data={props.data}
            last={index() === props.panels.length - 1}
            width={size.width()}
            plotWidth={plotWidth()}
            slots={slots()}
            hover={hover()}
            onHover={setHover}
            granularity={props.granularity}
            multiDay={props.multiDay}
            titleFor={props.titleFor}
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
  width: number;
  plotWidth: number;
  slots: ReturnType<typeof band>;
  hover: number | null;
  onHover: (index: number | null) => void;
  granularity: Granularity;
  multiDay: boolean;
  titleFor: ((t: number) => string) | undefined;
}) {
  const c = chartColors;
  const plotHeight = () => props.panel.height - CHART_MARGIN.top - CHART_MARGIN.bottom;
  const bottom = () => CHART_MARGIN.top + plotHeight();
  const isBars = () => props.panel.kind === "stack";

  const geometry = createMemo(() => {
    const { panel, data, slots } = props;
    const series = panel.series;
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
    const ticks = niceTicks(max, 4);
    const top = ticks[ticks.length - 1]!;
    const h = plotHeight();
    const y = (v: number) => CHART_MARGIN.top + h - (v / top) * h;
    const xs = data.map((_, i) => Y_WIDTH + slots.center(i));
    let paths: string[];
    let fills: string[] = [];
    if (panel.kind === "stack") {
      // Round the top of each column: the highest series with a value at that point.
      const topSeries = data.map((point) => {
        for (let k = series.length - 1; k >= 0; k--) if ((point[series[k]!.key] ?? 0) > 0) return k;
        return -1;
      });
      // Square segments, with a rounded end on each column's top segment.
      const base = new Float64Array(data.length);
      paths = series.map((s, k) => {
        const square: Rect[] = [];
        const rounded: Rect[] = [];
        for (let i = 0; i < data.length; i++) {
          const v = data[i]![s.key] ?? 0;
          const y0 = base[i]!;
          base[i] = y0 + v;
          if (v <= 0) continue;
          const yTop = y(y0 + v);
          const rect = { x: Y_WIDTH + slots.x(i), y: yTop, w: slots.bar, h: y(y0) - yTop };
          (topSeries[i] === k ? rounded : square).push(rect);
        }
        return barsPath(square, 0) + barsPath(rounded, 4);
      });
    } else {
      paths = series.map((s) =>
        linePath(
          xs,
          data.map((p) => (p[s.key] == null ? null : y(p[s.key]!))),
        ),
      );
      if (panel.kind === "area")
        fills = series.map((s) =>
          areaPath(
            xs,
            data.map((p) => (p[s.key] == null ? null : y(p[s.key]!))),
            bottom(),
          ),
        );
    }
    return { ticks, y, xs, paths, fills };
  });

  const xLabels = createMemo(() => {
    if (!props.last) return [];
    const tick = timeTick(props.granularity, props.multiDay);
    const data = props.data;
    const unit = props.granularity === "day" ? DAY_MS : HOUR_MS;
    const indices = labelIndices(
      data.length,
      props.slots.step,
      (i) => textWidth(tick(data[i]!.t)),
      28,
      (i, every) => Math.round(data[i]!.t / unit) % every === 0,
    );
    return indices.map((i) => ({ x: Y_WIDTH + props.slots.center(i), text: tick(data[i]!.t) }));
  });

  const tip = createMemo(() => {
    const i = props.hover;
    if (i == null) return null;
    const point = props.data[i];
    if (!point) return null;
    const panel = props.panel;
    const kind = isBars() ? "bar" : "line";
    const rows: TooltipRow[] = [...panel.series].reverse().map((s) => {
      const value = point[s.key];
      return {
        name: s.label,
        value: value == null ? "—" : panel.format(value),
        color: s.color,
        kind,
      };
    });
    if (panel.totalLabel) {
      let total = 0;
      for (const s of panel.series) total += point[s.key] ?? 0;
      rows.unshift({ name: panel.totalLabel, value: panel.format(total) });
    }
    const title = props.titleFor ? props.titleFor(point.t) : timeTitle(point.t, props.granularity);
    return { i, point, rows, title };
  });

  const move = (e: PointerEvent & { currentTarget: SVGRectElement }) => {
    const box = e.currentTarget.getBoundingClientRect();
    props.onHover(props.slots.index(e.clientX - box.left));
  };

  return (
    <div data-testid={`timeline-${props.panel.id}`}>
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1 pr-2 pl-1.5">
        <span class="text-[11px] font-medium text-slate-600 dark:text-slate-300">
          {props.panel.label}
        </span>
        <Show when={props.panel.series.length > 1}>
          <ChartLegend
            items={props.panel.series.map((s) => ({
              label: s.label,
              color: s.color,
              kind: isBars() ? "bar" : "line",
            }))}
          />
        </Show>
      </div>
      <div
        class="relative"
        style={{ height: `${props.panel.height + (props.last ? X_AXIS_HEIGHT : 0)}px` }}
      >
        <Show when={props.width > 0}>
          <svg
            width={props.width}
            height={props.panel.height + (props.last ? X_AXIS_HEIGHT : 0)}
            class="block overflow-visible"
            role="img"
            aria-label={props.panel.label}
          >
            <For each={geometry().ticks}>
              {(v) => (
                <>
                  <line
                    x1={Y_WIDTH}
                    x2={Y_WIDTH + props.plotWidth}
                    y1={geometry().y(v)}
                    y2={geometry().y(v)}
                    stroke={c().grid}
                  />
                  <text
                    x={Y_WIDTH - 8}
                    y={geometry().y(v)}
                    dy="0.32em"
                    text-anchor="end"
                    font-size="11"
                    fill={c().tick}
                  >
                    {props.panel.tick(v)}
                  </text>
                </>
              )}
            </For>
            <Show when={tip()}>
              {(t) =>
                isBars() ? (
                  <rect
                    x={Y_WIDTH + props.slots.x(t().i) - (props.slots.step - props.slots.bar) / 4}
                    y={CHART_MARGIN.top}
                    width={props.slots.bar + (props.slots.step - props.slots.bar) / 2}
                    height={plotHeight()}
                    fill={c().grid}
                    opacity="0.6"
                  />
                ) : (
                  <line
                    x1={geometry().xs[t().i]}
                    x2={geometry().xs[t().i]}
                    y1={CHART_MARGIN.top}
                    y2={bottom()}
                    stroke={c().axis}
                  />
                )
              }
            </Show>
            <For each={props.panel.series}>
              {(s, k) =>
                isBars() ? (
                  <path d={geometry().paths[k()]} fill={s.color} />
                ) : (
                  <>
                    <Show when={props.panel.kind === "area"}>
                      <path d={geometry().fills[k()]} fill={s.color} fill-opacity="0.1" />
                    </Show>
                    <path
                      d={geometry().paths[k()]}
                      fill="none"
                      stroke={s.color}
                      stroke-width="2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                    <Show when={props.data.length <= 2}>
                      <For each={props.data}>
                        {(point, i) => (
                          <Show when={point[s.key] != null}>
                            <circle
                              cx={geometry().xs[i()]}
                              cy={geometry().y(point[s.key] ?? 0)}
                              r="4"
                              fill={s.color}
                              stroke={c().surface}
                              stroke-width="2"
                            />
                          </Show>
                        )}
                      </For>
                    </Show>
                  </>
                )
              }
            </For>
            <Show when={!isBars() && tip()}>
              {(t) => (
                <For each={props.panel.series}>
                  {(s) => (
                    <Show when={t().point[s.key] != null}>
                      <circle
                        cx={geometry().xs[t().i]}
                        cy={geometry().y(t().point[s.key] ?? 0)}
                        r="4"
                        fill={s.color}
                        stroke={c().surface}
                        stroke-width="2"
                      />
                    </Show>
                  )}
                </For>
              )}
            </Show>
            <Show when={props.last}>
              <line
                x1={Y_WIDTH}
                x2={Y_WIDTH + props.plotWidth}
                y1={bottom()}
                y2={bottom()}
                stroke={c().axis}
              />
              <For each={xLabels()}>
                {(label) => (
                  <text
                    x={label.x}
                    y={bottom() + 6}
                    dy="0.71em"
                    text-anchor="middle"
                    font-size="11"
                    fill={c().tick}
                  >
                    {label.text}
                  </text>
                )}
              </For>
            </Show>
            <rect
              x={Y_WIDTH}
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
              <FloatingTooltip x={geometry().xs[t().i] ?? 0} y={4} width={props.width}>
                <TooltipCard title={t().title} rows={t().rows} />
              </FloatingTooltip>
            )}
          </Show>
        </Show>
      </div>
    </div>
  );
}
