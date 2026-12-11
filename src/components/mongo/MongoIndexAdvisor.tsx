import { useMemo } from "react";
import { Copy, Lightbulb } from "lucide-react";
import type { MongoQueryPattern } from "../../mongo/types";
import { useMongoStore } from "../../store/mongoStore";
import { formatDuration, formatNum } from "../../utils/format";
import { ghostButtonClass } from "../ui/primitives";
import { cn } from "../../utils/cn";

const { setActiveSlowQuery, showToast } = useMongoStore.getState();
const NO_PATTERNS: MongoQueryPattern[] = [];

type Pick = { lead: MongoQueryPattern; totalMs: number; runs: number; patternCount: number };

function copyIndex(index: string) {
  void navigator.clipboard.writeText(index).then(() => showToast("Index definition copied"));
}

function inspect(p: MongoQueryPattern) {
  const { userFilter } = useMongoStore.getState().filters;
  setActiveSlowQuery(
    userFilter !== "all" && !p.exampleQuery.user
      ? { ...p.exampleQuery, user: userFilter }
      : p.exampleQuery,
  );
}

/** The query patterns that cost the most time and would benefit from an index. */
export function MongoIndexAdvisor() {
  const patterns = useMongoStore((s) => s.result?.patterns ?? NO_PATTERNS);
  const picks = useMemo(() => {
    // One card per index: patterns that the same index would serve are summed.
    const byIndex = new Map<string, Pick>();
    for (const p of patterns) {
      if (!p.indexSuggestion || p.indexSuggestion.includes("/*")) continue;
      if (!p.isCollscan && p.scanRatio < 100) continue;
      const pick = byIndex.get(p.indexSuggestion);
      if (pick) {
        pick.totalMs += p.totalDurationMs;
        pick.runs += p.count;
        pick.patternCount += 1;
        if (p.totalDurationMs > pick.lead.totalDurationMs) pick.lead = p;
      } else {
        byIndex.set(p.indexSuggestion, {
          lead: p,
          totalMs: p.totalDurationMs,
          runs: p.count,
          patternCount: 1,
        });
      }
    }
    return [...byIndex.values()].sort((a, b) => b.totalMs - a.totalMs).slice(0, 4);
  }, [patterns]);
  if (picks.length === 0) return null;

  return (
    <section
      aria-label="Index advisor"
      className="overflow-hidden rounded-xl border border-amber-200 bg-amber-50/40 dark:border-amber-900/50 dark:bg-amber-950/10"
    >
      <header className="flex items-center gap-2 px-3.5 py-2.5">
        <Lightbulb className="size-4 text-amber-600 dark:text-amber-400" aria-hidden />
        <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Index advisor</h2>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          scans that cost the most time, with the index that would serve them
        </span>
      </header>
      <ul className="grid gap-px border-t border-amber-200/70 bg-amber-200/70 md:grid-cols-2 dark:border-amber-900/40 dark:bg-amber-900/40">
        {picks.map(({ lead: p, totalMs, runs, patternCount }) => (
          <li
            key={p.indexSuggestion}
            className="flex min-w-0 flex-col gap-2 bg-white px-3.5 py-2.5 dark:bg-slate-900"
          >
            <div className="flex items-baseline gap-2">
              <button
                type="button"
                onClick={() => inspect(p)}
                className="truncate text-[13px] font-semibold text-slate-900 hover:underline dark:text-slate-100"
                title={`${p.ns}: open an example query`}
              >
                {p.collection}
              </button>
              <span className="font-mono-data text-[11px] text-slate-500 dark:text-slate-400">
                {patternCount > 1 ? `${patternCount} query shapes` : p.op}
              </span>
              <span
                className={cn(
                  "ml-auto shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold",
                  p.isCollscan
                    ? "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                    : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300",
                )}
              >
                {p.isCollscan ? "COLLSCAN" : `${formatNum(Math.round(p.scanRatio))}× scanned`}
              </span>
            </div>
            <p className="text-xs text-slate-500 tabular-nums dark:text-slate-400">
              <span className="font-semibold text-slate-700 dark:text-slate-200">
                {formatDuration(totalMs)}
              </span>{" "}
              spent over {formatNum(runs)} runs · {formatNum(Math.round(p.avgDocsExamined))} docs
              examined per run
            </p>
            <div className="flex items-center gap-2 rounded-md bg-slate-900 py-1 pr-1 pl-3 dark:bg-slate-950">
              <code
                className="min-w-0 flex-1 truncate font-mono-data text-xs text-emerald-300"
                title={p.indexSuggestion}
              >
                {p.indexSuggestion}
              </code>
              <button
                type="button"
                onClick={() => copyIndex(p.indexSuggestion)}
                className={cn(
                  ghostButtonClass,
                  "h-6 px-2 text-xs text-slate-300 hover:bg-slate-800 hover:text-white",
                )}
              >
                <Copy className="size-3" aria-hidden />
                Copy
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
