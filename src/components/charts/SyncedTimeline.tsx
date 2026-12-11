import {
  Area,
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { useId } from "react";
import {
  axisProps,
  BAR,
  BAR_TOP,
  CHART_MARGIN,
  ChartLegend,
  TooltipCard,
  useChartColors,
  xAxisProps,
  type TooltipRow,
} from "./kit";
import { timeTick, timeTitle, type Granularity } from "./time";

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

const Y_WIDTH = 52;

/**
 * Small multiples over one time axis: each panel has its own y scale, and hovering any
 * panel shows every panel's values for that period.
 */
export function SyncedTimeline({
  data,
  granularity,
  multiDay,
  panels,
  titleFor,
}: {
  data: TimelinePoint[];
  granularity: Granularity;
  multiDay: boolean;
  panels: TimelinePanel[];
  /** Tooltip title for a point; defaults to its date and time. */
  titleFor?: (t: number) => string;
}) {
  const c = useChartColors();
  const syncId = useId();
  const tick = timeTick(granularity, multiDay);
  return (
    <div className="flex flex-col gap-1">
      {panels.map((panel, index) => {
        const last = index === panels.length - 1;
        const isBars = panel.kind === "stack";
        return (
          <div key={panel.id} data-testid={`timeline-${panel.id}`}>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pr-2 pl-1.5">
              <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                {panel.label}
              </span>
              {panel.series.length > 1 && (
                <ChartLegend
                  items={panel.series.map((s) => ({
                    label: s.label,
                    color: s.color,
                    kind: isBars ? "bar" : "line",
                  }))}
                />
              )}
            </div>
            <div style={{ height: panel.height + (last ? 22 : 0) }}>
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart
                  data={data}
                  syncId={syncId}
                  margin={CHART_MARGIN}
                  barCategoryGap="12%"
                >
                  <CartesianGrid stroke={c.grid} vertical={false} />
                  <XAxis
                    dataKey="t"
                    hide={!last}
                    {...xAxisProps(c)}
                    tickFormatter={tick}
                    minTickGap={28}
                  />
                  <YAxis
                    width={Y_WIDTH}
                    {...axisProps(c)}
                    tickFormatter={panel.tick}
                    allowDecimals={false}
                  />
                  <Tooltip
                    isAnimationActive={false}
                    cursor={isBars ? { fill: c.grid, opacity: 0.6 } : { stroke: c.axis }}
                    content={({ active, payload, label }) => {
                      if (!active || !payload?.length) return null;
                      // SAFETY: every payload entry carries the hovered TimelinePoint.
                      const point = payload[0]!.payload as TimelinePoint;
                      const rows: TooltipRow[] = [...panel.series].reverse().map((s) => {
                        const value = point[s.key];
                        return {
                          name: s.label,
                          value: value == null ? "—" : panel.format(value),
                          color: s.color,
                          kind: isBars ? "bar" : "line",
                        };
                      });
                      if (panel.totalLabel) {
                        let total = 0;
                        for (const s of panel.series) total += point[s.key] ?? 0;
                        rows.unshift({ name: panel.totalLabel, value: panel.format(total) });
                      }
                      const t = Number(label);
                      return (
                        <TooltipCard
                          title={titleFor ? titleFor(t) : timeTitle(t, granularity)}
                          rows={rows}
                        />
                      );
                    }}
                  />
                  {panel.series.map((s, i) =>
                    panel.kind === "stack" ? (
                      <Bar
                        key={s.key}
                        dataKey={s.key}
                        name={s.label}
                        stackId="stack"
                        fill={s.color}
                        radius={i === panel.series.length - 1 ? BAR_TOP : 0}
                        {...BAR}
                      />
                    ) : panel.kind === "area" ? (
                      <Area
                        key={s.key}
                        dataKey={s.key}
                        name={s.label}
                        type="monotone"
                        stroke={s.color}
                        strokeWidth={2}
                        fill={s.color}
                        fillOpacity={0.1}
                        isAnimationActive={false}
                      />
                    ) : (
                      <Line
                        key={s.key}
                        dataKey={s.key}
                        name={s.label}
                        type="monotone"
                        stroke={s.color}
                        strokeWidth={2}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        dot={data.length <= 2 ? { r: 4, strokeWidth: 2, stroke: c.surface } : false}
                        activeDot={{ r: 4, strokeWidth: 2, stroke: c.surface }}
                        connectNulls={false}
                        isAnimationActive={false}
                      />
                    ),
                  )}
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          </div>
        );
      })}
    </div>
  );
}
