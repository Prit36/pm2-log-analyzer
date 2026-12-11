import { useShallow } from "zustand/react/shallow";
import { useMongoStore } from "../../store/mongoStore";
import { formatCompact, formatMs, formatNum } from "../../utils/format";
import { cn } from "../../utils/cn";
import type { MongoTimeBucket } from "../../mongo/types";
import { Sparkline } from "../ui/primitives";

type Item = {
  label: string;
  value: string;
  detail: string;
  tone?: string | undefined;
  title?: string;
};

const EMPTY: MongoTimeBucket[] = [];

/** Headline slow-query figures: one lead tile with the load curve, then the supporting numbers. */
export function MongoKpiRow() {
  const { summary, connections, errorEvents, buckets } = useMongoStore(
    useShallow((s) => ({
      summary: s.result?.summary,
      connections: s.result?.connections,
      errorEvents: s.result?.errors.reduce((sum, e) => sum + e.count, 0) ?? 0,
      buckets: s.result?.timeBuckets ?? EMPTY,
    })),
  );
  if (!summary) return null;

  const collscanShare =
    summary.slowQueryCount > 0 ? (summary.collscanCount / summary.slowQueryCount) * 100 : 0;

  const items: Item[] = [
    {
      label: "Collection scans",
      value: formatNum(summary.collscanCount),
      detail:
        summary.collscanCount > 0
          ? `${collscanShare < 1 && collscanShare > 0 ? "<1" : Math.round(collscanShare)}% of slow queries`
          : "every query used an index",
      tone:
        summary.collscanCount > 0
          ? "text-amber-600 dark:text-amber-400"
          : "text-emerald-600 dark:text-emerald-400",
    },
    {
      label: "p95 duration",
      value: formatMs(summary.p95DurationMs),
      detail: `p50 ${formatMs(summary.p50DurationMs)} · p99 ${formatMs(summary.p99DurationMs)}`,
    },
    {
      label: "Slowest query",
      value: formatMs(summary.maxDurationMs),
      detail: `avg ${formatMs(summary.avgDurationMs)}`,
    },
    {
      label: "Scan ratio",
      value:
        summary.overallScanRatio >= 1
          ? `${formatNum(Math.round(summary.overallScanRatio))}×`
          : "≤1×",
      detail: `${formatCompact(summary.totalDocsExamined)} docs examined`,
      tone: summary.overallScanRatio >= 100 ? "text-rose-600 dark:text-rose-400" : undefined,
      title: `${formatNum(summary.totalDocsExamined)} examined / ${formatNum(summary.totalReturned)} returned`,
    },
    {
      label: "Peak connections",
      value: connections?.peakConcurrent ? formatNum(connections.peakConcurrent) : "—",
      detail: errorEvents > 0 ? `${formatNum(errorEvents)} engine events` : "no engine errors",
    },
  ];

  return (
    <section
      data-testid="mongo-kpi-row"
      aria-label="MongoDB key metrics"
      className="grid overflow-hidden rounded-xl border border-slate-200 bg-white lg:grid-cols-[minmax(16rem,1.2fr)_3fr] dark:border-slate-800 dark:bg-slate-900"
    >
      <div className="flex flex-col border-b border-slate-200 bg-emerald-50/60 px-4 py-3 lg:border-r lg:border-b-0 dark:border-slate-800 dark:bg-emerald-950/20">
        <span className="text-xs font-medium text-emerald-800 dark:text-emerald-300">
          Slow queries
        </span>
        <span className="mt-1 font-mono-data text-2xl font-semibold tracking-tight tabular-nums text-slate-900 dark:text-white">
          {formatNum(summary.slowQueryCount)}
        </span>
        <span className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
          {formatNum(summary.uniquePatterns)} query shapes · {formatNum(summary.uniqueCollections)}{" "}
          collections
        </span>
        <div className="mt-auto pt-2">
          <Sparkline
            values={buckets.map((b) => b.queryCount)}
            strokeClass="stroke-emerald-600 dark:stroke-emerald-400"
            fillClass="fill-emerald-500/15"
            className="h-7"
          />
        </div>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5">
        {items.map((item) => (
          <div
            key={item.label}
            title={item.title}
            className="flex min-w-0 flex-col border-slate-100 px-3.5 py-3 not-last:border-r max-xl:border-b dark:border-slate-800"
          >
            <span className="truncate text-xs text-slate-500 dark:text-slate-400">
              {item.label}
            </span>
            <span
              className={cn(
                "mt-1 font-mono-data text-xl font-semibold tabular-nums text-slate-900 dark:text-slate-100",
                item.tone,
              )}
            >
              {item.value}
            </span>
            <span className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
              {item.detail}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
