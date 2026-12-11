import { useShallow } from "zustand/react/shallow";
import { EMPTY_HOURLY, useAnalysisStore } from "../store/analysisStore";
import { formatMs, formatNum } from "../utils/format";
import { cn } from "../utils/cn";
import { Sparkline } from "./ui/primitives";

type Tile = {
  label: string;
  value: string;
  detail: string;
  tone?: string | undefined;
  trend?: number[];
  trendStroke?: string;
  trendFill?: string;
};

function errorTone(rate: number): string {
  if (rate >= 0.05) return "text-rose-600 dark:text-rose-400";
  if (rate >= 0.01) return "text-amber-600 dark:text-amber-400";
  return "text-emerald-600 dark:text-emerald-400";
}

function pct(n: number, total: number): string {
  if (total === 0) return "0%";
  const v = (n / total) * 100;
  return `${v > 0 && v < 0.1 ? "<0.1" : v.toFixed(v >= 10 ? 0 : 1)}%`;
}

/** Headline numbers, each with the hour-of-day shape behind it. */
export function KpiRow() {
  const { summary, endpoints, hourly, cron } = useAnalysisStore(
    useShallow((s) => ({
      summary: s.result?.summary,
      endpoints: s.result?.api.length ?? 0,
      hourly: s.result?.hourlyStats ?? EMPTY_HOURLY,
      cron: s.result?.cronSummary,
    })),
  );
  if (!summary) return null;

  const rate = summary.matched > 0 ? summary.errors / summary.matched : 0;
  const tiles: Tile[] = [
    {
      label: "Requests",
      value: formatNum(summary.matched),
      detail: `${formatNum(endpoints)} endpoints`,
      trend: hourly.map((h) => h.count),
      trendStroke: "stroke-blue-500",
      trendFill: "fill-blue-500/10",
    },
    {
      label: "Error rate",
      value: pct(summary.errors, summary.matched),
      detail: `${formatNum(summary.errors)} responses ≥ 400`,
      tone: errorTone(rate),
      trend: hourly.map((h) => (h.count > 0 ? h.errorCount / h.count : 0)),
      trendStroke: "stroke-rose-500",
      trendFill: "fill-rose-500/10",
    },
    {
      label: "p95 latency",
      value: formatMs(summary.p95Ms),
      detail: `avg ${formatMs(summary.avg)} · max ${formatMs(summary.max)}`,
      tone: "text-blue-600 dark:text-blue-400",
      trend: hourly.map((h) => h.p95Ms),
      trendStroke: "stroke-violet-500",
      trendFill: "fill-violet-500/10",
    },
    {
      label: "Slow (≥ 3 s)",
      value: formatNum(summary.slow),
      detail: `${pct(summary.slow, summary.matched)} of requests`,
      tone: summary.slow > 0 ? "text-amber-600 dark:text-amber-400" : undefined,
    },
  ];
  if (cron && cron.starts + cron.dones + cron.fails > 0) {
    tiles.push({
      label: "Cron jobs",
      value: formatNum(cron.jobs),
      detail: cron.fails > 0 ? `${formatNum(cron.fails)} failed runs` : "no failed runs",
      tone: cron.fails > 0 ? "text-rose-600 dark:text-rose-400" : undefined,
    });
  }

  return (
    <section
      data-testid="kpi-row"
      aria-label="Summary"
      className={cn(
        "grid grid-cols-2 gap-3",
        tiles.length === 5 ? "md:grid-cols-3 xl:grid-cols-5" : "md:grid-cols-4",
      )}
    >
      {tiles.map((t) => (
        <div
          key={t.label}
          className="flex min-w-0 flex-col rounded-xl border border-slate-200 bg-white px-3.5 pt-2.5 pb-1.5 dark:border-slate-800 dark:bg-slate-900"
        >
          <span className="text-xs font-medium text-slate-500 dark:text-slate-400">{t.label}</span>
          <span
            className={cn(
              "mt-1 font-mono-data text-2xl font-semibold tracking-tight tabular-nums text-slate-900 dark:text-white",
              t.tone,
            )}
          >
            {t.value}
          </span>
          <span className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
            {t.detail}
          </span>
          <div className="mt-auto pt-1">
            {t.trend && t.trendStroke && t.trendFill ? (
              <Sparkline
                values={t.trend}
                strokeClass={t.trendStroke}
                fillClass={t.trendFill}
                className="h-6"
              />
            ) : (
              <div className="h-6" />
            )}
          </div>
        </div>
      ))}
    </section>
  );
}
