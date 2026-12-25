import { formatShare, formatCountAxisTick, formatMs, formatNum } from "../../preferences/numbers";
import { createMemo, createSignal, For, Show } from "solid-js";
import { binLabel, binOf, LATENCY_BIN_COUNT, LATENCY_BIN_EDGES_MS } from "../../logs/latencyBins";
import {
  CHART_MARGIN,
  ChartEmpty,
  ChartLegend,
  chartColors,
  FloatingTooltip,
  TooltipCard,
  X_AXIS_HEIGHT,
  type TooltipRow,
} from "./kit";
import { band, barsPath, createSize, labelIndices, niceTicks, textWidth } from "./svg";

type HistogramMarker = { label: string; ms: number | null | undefined };

type BinRow = { i: number; count: number; below: number };

const Y_WIDTH = 44;

/**
 * Latency histogram over the shared log-scale bins. Markers (p50/p95/p99) are drawn as
 * lines through the bin that holds them, keyed in the legend with their values.
 */
export function LatencyHistogram(props: {
  bins: ArrayLike<number>;
  color: string;
  unit: string;
  markers?: HistogramMarker[];
  height: number;
}) {
  const c = chartColors;
  const size = createSize();
  const [hover, setHover] = createSignal<number | null>(null);

  const table = createMemo(() => {
    const bins = props.bins;
    let total = 0;
    let first = -1;
    let last = -1;
    for (let i = 0; i < LATENCY_BIN_COUNT; i++) {
      const count = bins[i] ?? 0;
      total += count;
      if (count > 0) {
        if (first < 0) first = i;
        last = i;
      }
    }
    const rows: BinRow[] = [];
    if (total === 0) return { rows, total };
    // Keep a few bins of context so one busy bin does not fill the whole chart.
    const lo = Math.max(0, Math.min(first, last - 4));
    const hi = Math.min(LATENCY_BIN_COUNT - 1, Math.max(last, lo + 5));
    let below = 0;
    for (let i = 0; i < lo; i++) below += bins[i] ?? 0;
    for (let i = lo; i <= hi; i++) {
      const count = bins[i] ?? 0;
      below += count;
      rows.push({ i, count, below: below / total });
    }
    return { rows, total };
  });

  const markers = () =>
    (props.markers ?? []).filter(
      (m): m is { label: string; ms: number } => m.ms != null && Number.isFinite(m.ms),
    );
  // p50 / p95 / p99 in distinct, high-contrast colours: pale blues vanished against the bars.
  const markerColor = (index: number) => {
    const colors = [c().muted, c().text, c().warn];
    return colors[Math.min(index, colors.length - 1)]!;
  };

  const plotWidth = () => Math.max(0, size.width() - Y_WIDTH - CHART_MARGIN.right);
  const plotHeight = () => Math.max(0, size.height() - CHART_MARGIN.top - X_AXIS_HEIGHT);
  const bottom = () => CHART_MARGIN.top + plotHeight();

  const geometry = createMemo(() => {
    const { rows } = table();
    const slots = band(rows.length, plotWidth(), 0.14, 40);
    let max = 0;
    for (const row of rows) if (row.count > max) max = row.count;
    const ticks = niceTicks(max, 4);
    const top = ticks[ticks.length - 1]!;
    const h = plotHeight();
    const y = (v: number) => CHART_MARGIN.top + h - (v / top) * h;
    const bars = barsPath(
      rows.map((row, k) =>
        row.count > 0
          ? { x: Y_WIDTH + slots.x(k), y: y(row.count), w: slots.bar, h: y(0) - y(row.count) }
          : null,
      ),
      4,
    );
    const labels = labelIndices(
      rows.length,
      slots.step,
      (k) => textWidth(binLabel(rows[k]!.i)),
      6,
    ).map((k) => ({ x: Y_WIDTH + slots.center(k), text: binLabel(rows[k]!.i) }));
    // A marker sits at the center of its bin, when that bin is on the chart.
    const first = rows[0]?.i ?? 0;
    const lines = markers().map((m) => {
      const k = binOf(m.ms) - first;
      return k >= 0 && k < rows.length ? Y_WIDTH + slots.center(k) : null;
    });
    return { slots, ticks, top, y, bars, labels, lines };
  });

  const tip = createMemo(() => {
    const k = hover();
    const { rows, total } = table();
    const row = k == null ? undefined : rows[k];
    if (k == null || !row) return null;
    const upper = LATENCY_BIN_EDGES_MS[row.i];
    const tipRows: TooltipRow[] = [
      { name: props.unit, value: formatNum(row.count), color: props.color, kind: "bar" },
      { name: `of ${formatNum(total)}`, value: formatShare(row.count, total) },
    ];
    if (upper) tipRows.push({ name: `under ${formatMs(upper)}`, value: formatShare(row.below, 1) });
    return { k, title: binLabel(row.i), rows: tipRows };
  });

  const move = (e: PointerEvent & { currentTarget: SVGRectElement }) => {
    const box = e.currentTarget.getBoundingClientRect();
    setHover(geometry().slots.index(e.clientX - box.left));
  };

  return (
    <Show
      when={table().rows.length > 0}
      fallback={<ChartEmpty height={props.height}>No timed {props.unit}.</ChartEmpty>}
    >
      <div class="flex flex-1 flex-col gap-1">
        <Show when={markers().length > 0}>
          <div class="pl-1.5">
            <ChartLegend
              items={markers().map((m, index) => ({
                label: `${m.label} ${formatMs(m.ms)}`,
                color: markerColor(index),
                kind: "line",
              }))}
            />
          </div>
        </Show>
        <div class="relative flex-1" style={{ "min-height": `${props.height}px` }}>
          <div ref={size.ref} class="absolute inset-0" onPointerLeave={() => setHover(null)}>
            <Show when={size.width() > 0 && size.height() > 0}>
              <svg
                width={size.width()}
                height={size.height()}
                class="block overflow-visible"
                role="img"
                aria-label={`Latency distribution of ${props.unit}`}
              >
                <For each={geometry().ticks}>
                  {(v) => (
                    <>
                      <line
                        x1={Y_WIDTH}
                        x2={Y_WIDTH + plotWidth()}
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
                        {formatCountAxisTick(v, geometry().top)}
                      </text>
                    </>
                  )}
                </For>
                <Show when={tip()}>
                  {(t) => (
                    <rect
                      x={Y_WIDTH + t().k * geometry().slots.step}
                      y={CHART_MARGIN.top}
                      width={geometry().slots.step}
                      height={plotHeight()}
                      fill={c().grid}
                      opacity="0.6"
                    />
                  )}
                </Show>
                <path d={geometry().bars} fill={props.color} />
                <For each={geometry().lines}>
                  {(x, index) => (
                    <Show when={x != null}>
                      {/* A surface-coloured outline keeps the marker visible over a bar. */}
                      <line
                        x1={x ?? 0}
                        x2={x ?? 0}
                        y1={CHART_MARGIN.top}
                        y2={bottom()}
                        stroke={c().surface}
                        stroke-width="5"
                      />
                      <line
                        x1={x ?? 0}
                        x2={x ?? 0}
                        y1={CHART_MARGIN.top}
                        y2={bottom()}
                        stroke={markerColor(index())}
                        stroke-width="2"
                        stroke-dasharray="5 3"
                      />
                    </Show>
                  )}
                </For>
                <line
                  x1={Y_WIDTH}
                  x2={Y_WIDTH + plotWidth()}
                  y1={bottom()}
                  y2={bottom()}
                  stroke={c().axis}
                />
                <For each={geometry().labels} keyed={false}>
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
                <rect
                  x={Y_WIDTH}
                  y={CHART_MARGIN.top}
                  width={plotWidth()}
                  height={plotHeight()}
                  fill="transparent"
                  onPointerMove={move}
                  onPointerDown={move}
                />
              </svg>
              <Show when={tip()}>
                {(t) => (
                  <FloatingTooltip
                    x={Y_WIDTH + geometry().slots.center(t().k)}
                    y={8}
                    width={size.width()}
                  >
                    <TooltipCard title={t().title} rows={t().rows} />
                  </FloatingTooltip>
                )}
              </Show>
            </Show>
          </div>
        </div>
      </div>
    </Show>
  );
}
