import { useMemo } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { formatCompact, formatMs, formatNum } from "../../utils/format";
import { binLabel, binOf, LATENCY_BIN_COUNT, LATENCY_BIN_EDGES_MS } from "../../utils/latencyBins";
import {
  axisProps,
  BAR_TOP,
  CHART_MARGIN,
  ChartEmpty,
  ChartLegend,
  share,
  TooltipCard,
  useChartColors,
  xAxisProps,
} from "./kit";

export type HistogramMarker = { label: string; ms: number | null | undefined };

type BinRow = { i: number; count: number; share: number; below: number };

/**
 * Latency histogram over the shared log-scale bins. Markers (p50/p95/p99) are drawn as
 * lines through the bin that holds them, keyed in the legend with their values.
 */
export function LatencyHistogram({
  bins,
  color,
  unit,
  markers = [],
  height,
}: {
  bins: ArrayLike<number>;
  color: string;
  unit: string;
  markers?: HistogramMarker[];
  height: number;
}) {
  const c = useChartColors();
  const { rows, total } = useMemo(() => {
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
      rows.push({ i, count, share: count / total, below: below / total });
    }
    return { rows, total };
  }, [bins]);

  const shown = markers.filter(
    (m): m is { label: string; ms: number } => m.ms != null && Number.isFinite(m.ms),
  );
  if (rows.length === 0) return <ChartEmpty height={height}>No timed {unit}.</ChartEmpty>;

  return (
    <div className="flex flex-1 flex-col gap-1">
      {shown.length > 0 && (
        <div className="pl-1.5">
          <ChartLegend
            items={shown.map((m, index) => ({
              label: `${m.label} ${formatMs(m.ms)}`,
              color: c.pct[Math.min(index, c.pct.length - 1)]!,
              kind: "line",
            }))}
          />
        </div>
      )}
      <div className="relative flex-1" style={{ minHeight: height }}>
        <div className="absolute inset-0">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={rows} margin={CHART_MARGIN} barCategoryGap="14%">
              <CartesianGrid stroke={c.grid} vertical={false} />
              <XAxis
                dataKey="i"
                {...xAxisProps(c)}
                tickFormatter={(i: number) => binLabel(i)}
                interval="preserveStartEnd"
                minTickGap={6}
              />
              <YAxis width={44} {...axisProps(c)} tickFormatter={(v: number) => formatCompact(v)} />
              <Tooltip
                isAnimationActive={false}
                cursor={{ fill: c.grid, opacity: 0.6 }}
                content={({ active, payload }) => {
                  if (!active || !payload?.length) return null;
                  // SAFETY: the payload is one of the BinRow entries built above.
                  const row = payload[0]!.payload as BinRow;
                  const upper = LATENCY_BIN_EDGES_MS[row.i];
                  return (
                    <TooltipCard
                      title={binLabel(row.i)}
                      rows={[
                        { name: unit, value: formatNum(row.count), color, kind: "bar" },
                        { name: `of ${formatNum(total)}`, value: share(row.count, total) },
                        ...(upper
                          ? [{ name: `under ${formatMs(upper)}`, value: share(row.below, 1) }]
                          : []),
                      ]}
                    />
                  );
                }}
              />
              <Bar
                dataKey="count"
                fill={color}
                radius={BAR_TOP}
                maxBarSize={40}
                isAnimationActive={false}
              />
              {shown.map((m, index) => (
                <ReferenceLine
                  key={m.label}
                  x={binOf(m.ms)}
                  stroke={c.pct[Math.min(index, c.pct.length - 1)]}
                  strokeWidth={2}
                  ifOverflow="hidden"
                />
              ))}
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  );
}
