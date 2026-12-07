import { useDeferredValue, useMemo, useState } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { useShallow } from "zustand/react/shallow";
import type { AggregatedEndpoint } from "../parser";
import { formatDate, formatMs, formatNum } from "../utils/format";
import { PALETTE } from "../utils/palette";
import { Activity, BarChart3, CalendarDays, Clock, Columns2, Flame, Rows } from "lucide-react";
import { EMPTY_DAILY, EMPTY_HOURLY, useAnalysisStore } from "../store/analysisStore";

type ChartMode = "dailyTrend" | "timeOfDay" | "throughput" | "distribution" | "topP95";

const { toggleChartLayout } = useAnalysisStore.getState();

export function LatencyChart({ rows: liveRows }: { rows: AggregatedEndpoint[] }) {
  const {
    hourlyStats: liveHourlyStats,
    dailyStats: liveDailyStats,
    isDark,
    dateFilter,
    chartLayout,
  } = useAnalysisStore(
    useShallow((s) => ({
      hourlyStats: s.result?.hourlyStats ?? EMPTY_HOURLY,
      dailyStats: s.result?.dailyStats ?? EMPTY_DAILY,
      isDark: s.theme === "dark",
      dateFilter: s.filters.dateFilter,
      chartLayout: s.chartLayout,
    })),
  );
  // New data reaches the charts in a deferred render, so the KPI row and the API table
  // are committed and painted first.
  const rows = useDeferredValue(liveRows);
  const hourlyStats = useDeferredValue(liveHourlyStats);
  const dailyStats = useDeferredValue(liveDailyStats);
  const [mode, setMode] = useState<ChartMode>(
    liveDailyStats.length > 1 ? "dailyTrend" : "timeOfDay",
  );

  const gridStroke = isDark ? PALETTE.grid.dark : PALETTE.grid.light;
  const tickColor = isDark ? PALETTE.tick.dark : PALETTE.tick.light;
  const categoryTickColor = isDark ? PALETTE.categoryTick.dark : PALETTE.categoryTick.light;
  const tooltipStyle = isDark
    ? {
        fontSize: 12,
        borderRadius: 8,
        backgroundColor: PALETTE.tooltip.dark.bg,
        border: `1px solid ${PALETTE.tooltip.dark.border}`,
        color: PALETTE.tooltip.dark.text,
        boxShadow: "0 10px 25px -5px rgba(0, 0, 0, 0.5)",
      }
    : { fontSize: 12, borderRadius: 6, border: `1px solid ${PALETTE.tooltip.light.border}` };

  const top20Data = useMemo(
    () =>
      rows.slice(0, 20).map((r) => ({
        name: `${r.method} ${r.path.length > 36 ? `${r.path.slice(0, 34)}…` : r.path}`,
        p95: Math.round(r.p95Ms),
        p99: Math.round(r.p99Ms),
        avg: Math.round(r.avgMs),
        full: `${r.method} ${r.path}`,
      })),
    [rows],
  );

  const distributionData = useMemo(() => {
    const buckets = [
      { label: "<50ms", count: 0, fill: PALETTE.distribution[0] },
      { label: "50-100ms", count: 0, fill: PALETTE.distribution[1] },
      { label: "100-300ms", count: 0, fill: PALETTE.distribution[2] },
      { label: "300-500ms", count: 0, fill: PALETTE.distribution[3] },
      { label: "500ms-1s", count: 0, fill: PALETTE.distribution[4] },
      { label: "1s-3s", count: 0, fill: PALETTE.distribution[5] },
      { label: ">3s", count: 0, fill: PALETTE.distribution[6] },
    ];

    const classify = (ms: number) => {
      if (ms < 50) return 0;
      if (ms < 100) return 1;
      if (ms < 300) return 2;
      if (ms < 500) return 3;
      if (ms < 1000) return 4;
      if (ms < 3000) return 5;
      return 6;
    };

    for (const r of rows) {
      const c = r.count;
      if (c <= 0) continue;
      const c50 = Math.round(c * 0.5);
      const c90 = Math.round(c * 0.4);
      const c95 = Math.round(c * 0.05);
      const c99 = Math.round(c * 0.04);
      const cMax = Math.max(0, c - c50 - c90 - c95 - c99);

      buckets[classify(r.p50Ms)]!.count += c50;
      buckets[classify((r.p50Ms + r.p90Ms) / 2)]!.count += c90;
      buckets[classify((r.p90Ms + r.p95Ms) / 2)]!.count += c95;
      buckets[classify((r.p95Ms + r.p99Ms) / 2)]!.count += c99;
      buckets[classify(r.maxMs)]!.count += cMax;
    }
    return buckets;
  }, [rows]);

  const hasData = rows.length > 0 || hourlyStats.some((h) => h.count > 0);

  return (
    <section className="flex flex-col rounded border border-slate-200 bg-white shadow-xs dark:border-slate-800/80 dark:bg-slate-900/80 dark:shadow-md dark:shadow-black/20">
      <div className="flex flex-col gap-2 border-b border-slate-200 px-3.5 py-2.5 dark:border-slate-800">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-300">
              API Visual Analytics
            </h2>
            {dateFilter !== "all" && (
              <span className="inline-flex items-center rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700 dark:bg-blue-950/60 dark:text-blue-300">
                {formatDate(dateFilter)}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => toggleChartLayout()}
            className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
            title={
              chartLayout === "wide"
                ? "Switch to Split Side-by-Side View"
                : "Expand Chart to Full Width View"
            }
          >
            {chartLayout === "wide" ? (
              <>
                <Columns2 className="h-3 w-3" />
                <span>Split View</span>
              </>
            ) : (
              <>
                <Rows className="h-3 w-3" />
                <span>Wide View</span>
              </>
            )}
          </button>
        </div>
        <div className="flex w-full items-center gap-1 rounded bg-slate-100 p-0.5 text-xs dark:bg-slate-950">
          {dailyStats.length > 1 && (
            <button
              type="button"
              onClick={() => setMode("dailyTrend")}
              className={`flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded px-2 py-1 font-medium transition-colors cursor-pointer ${
                mode === "dailyTrend"
                  ? "bg-white text-blue-600 shadow-xs dark:bg-blue-600 dark:text-white dark:shadow-md dark:shadow-blue-950/50"
                  : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
              }`}
              title="Daily Trend (Requests, Latency, Errors across all days)"
            >
              <CalendarDays className="h-3.5 w-3.5" />
              <span>Trend</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setMode("timeOfDay")}
            className={`flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded px-2 py-1 font-medium transition-colors cursor-pointer ${
              mode === "timeOfDay"
                ? "bg-white text-blue-600 shadow-xs dark:bg-blue-600 dark:text-white dark:shadow-md dark:shadow-blue-950/50"
                : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
            }`}
            title="Time of Day vs Latency Trend"
          >
            <Clock className="h-3.5 w-3.5" />
            <span>{dailyStats.length > 1 ? "Latency" : "Time vs Latency"}</span>
          </button>
          <button
            type="button"
            onClick={() => setMode("throughput")}
            className={`flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded px-2 py-1 font-medium transition-colors cursor-pointer ${
              mode === "throughput"
                ? "bg-white text-blue-600 shadow-xs dark:bg-blue-600 dark:text-white dark:shadow-md dark:shadow-blue-950/50"
                : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
            }`}
            title="Hourly Request Volume & Error Rate"
          >
            <BarChart3 className="h-3.5 w-3.5" />
            <span>{dailyStats.length > 1 ? "Volume" : "Hourly Volume"}</span>
          </button>
          <button
            type="button"
            onClick={() => setMode("distribution")}
            className={`flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded px-2 py-1 font-medium transition-colors cursor-pointer ${
              mode === "distribution"
                ? "bg-white text-blue-600 shadow-xs dark:bg-blue-600 dark:text-white dark:shadow-md dark:shadow-blue-950/50"
                : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
            }`}
            title="Latency Distribution Buckets"
          >
            <Activity className="h-3.5 w-3.5" />
            <span>{dailyStats.length > 1 ? "Dist" : "Distribution"}</span>
          </button>
          <button
            type="button"
            onClick={() => setMode("topP95")}
            className={`flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded px-2 py-1 font-medium transition-colors cursor-pointer ${
              mode === "topP95"
                ? "bg-white text-blue-600 shadow-xs dark:bg-blue-600 dark:text-white dark:shadow-md dark:shadow-blue-950/50"
                : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
            }`}
            title="Top p95 Slowest Endpoints"
          >
            <Flame className="h-3.5 w-3.5" />
            <span>{dailyStats.length > 1 ? "Slowest" : "Top Slowest"}</span>
          </button>
        </div>
      </div>

      {!hasData ? (
        <div className="px-3 py-12 text-center text-sm text-slate-400 dark:text-slate-500">
          No chart data available yet.
        </div>
      ) : (
        <div style={{ height: chartLayout === "wide" ? 400 : 340 }} className="px-3 py-3 w-full">
          <ResponsiveContainer width="100%" height="100%">
            {mode === "dailyTrend" ? (
              <ComposedChart data={dailyStats} margin={{ top: 10, right: 16, left: 0, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={gridStroke} vertical={false} />
                <XAxis
                  dataKey="date"
                  tick={{ fontSize: 10, fill: tickColor }}
                  tickFormatter={(v) => formatDate(String(v))}
                />
                <YAxis
                  yAxisId="left"
                  tick={{ fontSize: 10, fill: tickColor }}
                  tickFormatter={(v) => formatNum(Number(v))}
                />
                <YAxis
                  yAxisId="right"
                  orientation="right"
                  tick={{ fontSize: 10, fill: PALETTE.latency.p99 }}
                  tickFormatter={(v) => formatMs(Number(v))}
                />
                <Tooltip
                  formatter={(val, name) => [
                    name === "P95 Latency" || name === "Avg Latency"
                      ? formatMs(Number(val ?? 0))
                      : formatNum(Number(val ?? 0)),
                    String(name),
                  ]}
                  labelFormatter={(lbl) => `Date: ${formatDate(String(lbl))}`}
                  contentStyle={tooltipStyle}
                />
                <Legend
                  iconType="circle"
                  wrapperStyle={{ fontSize: 11, paddingTop: 4, color: tickColor }}
                />
                <Bar
                  yAxisId="left"
                  dataKey="count"
                  name="Requests"
                  fill={PALETTE.throughput.bar.light}
                  radius={[3, 3, 0, 0]}
                  maxBarSize={32}
                />
                <Line
                  yAxisId="left"
                  type="monotone"
                  dataKey="errorCount"
                  name="Errors"
                  stroke={PALETTE.throughput.error}
                  strokeWidth={2}
                  dot={{ r: 3, fill: PALETTE.throughput.error }}
                />
                <Line
                  yAxisId="right"
                  type="monotone"
                  dataKey="p95Ms"
                  name="P95 Latency"
                  stroke={PALETTE.latency.p99}
                  strokeWidth={2}
                  dot={{ r: 3, fill: PALETTE.latency.p99 }}
                />
                <Line
                  yAxisId="right"
                  type="monotone"
                  dataKey="avgMs"
                  name="Avg Latency"
                  stroke={PALETTE.latency.avg}
                  strokeWidth={1.5}
                  strokeDasharray="4 4"
                  dot={{ r: 2, fill: PALETTE.latency.avg }}
                />
              </ComposedChart>
            ) : mode === "timeOfDay" ? (
              <AreaChart data={hourlyStats} margin={{ top: 10, right: 16, left: 0, bottom: 4 }}>
                <defs>
                  <linearGradient id="p99Grad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={PALETTE.latency.p99} stopOpacity={0.3} />
                    <stop offset="95%" stopColor={PALETTE.latency.p99} stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="p95Grad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={PALETTE.latency.p95} stopOpacity={0.35} />
                    <stop offset="95%" stopColor={PALETTE.latency.p95} stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="avgGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={PALETTE.latency.avg} stopOpacity={0.3} />
                    <stop offset="95%" stopColor={PALETTE.latency.avg} stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke={gridStroke} vertical={false} />
                <XAxis dataKey="label" tick={{ fontSize: 10, fill: tickColor }} interval={2} />
                <YAxis
                  tick={{ fontSize: 10, fill: tickColor }}
                  tickFormatter={(v) => formatMs(Number(v))}
                />
                <Tooltip
                  formatter={(val, name) => [formatMs(Number(val ?? 0)), String(name)]}
                  labelFormatter={(lbl) => `Time: ${String(lbl)}`}
                  contentStyle={tooltipStyle}
                />
                <Legend
                  iconType="circle"
                  wrapperStyle={{ fontSize: 11, paddingTop: 4, color: tickColor }}
                />
                <Area
                  type="monotone"
                  dataKey="p99Ms"
                  name="P99 Latency"
                  stroke={PALETTE.latency.p99}
                  fillOpacity={1}
                  fill="url(#p99Grad)"
                  strokeWidth={2}
                />
                <Area
                  type="monotone"
                  dataKey="p95Ms"
                  name="P95 Latency"
                  stroke={PALETTE.latency.p95}
                  fillOpacity={1}
                  fill="url(#p95Grad)"
                  strokeWidth={2}
                />
                <Area
                  type="monotone"
                  dataKey="avgMs"
                  name="Avg Latency"
                  stroke={PALETTE.latency.avg}
                  fillOpacity={1}
                  fill="url(#avgGrad)"
                  strokeWidth={1.5}
                />
              </AreaChart>
            ) : mode === "throughput" ? (
              <ComposedChart data={hourlyStats} margin={{ top: 10, right: 16, left: 0, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={gridStroke} vertical={false} />
                <XAxis dataKey="label" tick={{ fontSize: 10, fill: tickColor }} interval={2} />
                <YAxis
                  yAxisId="left"
                  tick={{ fontSize: 10, fill: tickColor }}
                  tickFormatter={(v) => formatNum(Number(v))}
                />
                <YAxis
                  yAxisId="right"
                  orientation="right"
                  tick={{ fontSize: 10, fill: PALETTE.throughput.error }}
                  tickFormatter={(v) => formatNum(Number(v))}
                />
                <Tooltip
                  formatter={(val, name) => [formatNum(Number(val ?? 0)), String(name)]}
                  labelFormatter={(lbl) => `Hour: ${String(lbl)}`}
                  contentStyle={tooltipStyle}
                />
                <Legend
                  iconType="circle"
                  wrapperStyle={{ fontSize: 11, paddingTop: 4, color: tickColor }}
                />
                <Bar
                  yAxisId="left"
                  dataKey="count"
                  name="Total Requests"
                  fill={PALETTE.throughput.bar.light}
                  radius={[3, 3, 0, 0]}
                  maxBarSize={22}
                />
                <Line
                  yAxisId="right"
                  type="monotone"
                  dataKey="errorCount"
                  name="Errors (4xx/5xx)"
                  stroke={PALETTE.throughput.error}
                  strokeWidth={2}
                  dot={{ r: 3, fill: PALETTE.throughput.error }}
                />
              </ComposedChart>
            ) : mode === "distribution" ? (
              <BarChart data={distributionData} margin={{ top: 10, right: 16, left: 0, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={gridStroke} vertical={false} />
                <XAxis dataKey="label" tick={{ fontSize: 10, fill: tickColor }} />
                <YAxis
                  tick={{ fontSize: 10, fill: tickColor }}
                  tickFormatter={(v) => formatNum(Number(v))}
                />
                <Tooltip
                  formatter={(val) => [formatNum(Number(val ?? 0)), "Requests"]}
                  labelFormatter={(lbl) => `Latency Range: ${String(lbl)}`}
                  contentStyle={tooltipStyle}
                />
                <Bar
                  dataKey="count"
                  fill={PALETTE.latency.p95}
                  radius={[4, 4, 0, 0]}
                  maxBarSize={36}
                />
              </BarChart>
            ) : (
              <BarChart
                data={top20Data}
                layout="vertical"
                margin={{ top: 4, right: 16, left: 4, bottom: 4 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke={gridStroke} horizontal={false} />
                <XAxis
                  type="number"
                  tick={{ fontSize: 10, fill: tickColor }}
                  tickFormatter={(v) => formatMs(Number(v))}
                />
                <YAxis
                  type="category"
                  dataKey="name"
                  width={150}
                  tick={{
                    fontSize: 9,
                    fill: categoryTickColor,
                    fontFamily: "IBM Plex Mono, monospace",
                  }}
                />
                <Tooltip
                  formatter={(value) => [formatMs(Number(value ?? 0)), "P95 Latency"]}
                  labelFormatter={(_, payload) => {
                    // SAFETY: Recharts tooltips for topEndpoints receive the data item containing the endpoint full path.
                    const p = payload?.[0]?.payload as { full?: string } | undefined;
                    return p?.full ?? "";
                  }}
                  contentStyle={tooltipStyle}
                />
                <Bar
                  dataKey="p95"
                  fill={PALETTE.latency.p95}
                  radius={[0, 3, 3, 0]}
                  maxBarSize={18}
                />
              </BarChart>
            )}
          </ResponsiveContainer>
        </div>
      )}
    </section>
  );
}
