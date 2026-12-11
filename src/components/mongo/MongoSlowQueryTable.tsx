import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ExternalLink,
  Flame,
  Info,
  RotateCcw,
} from "lucide-react";
import { useMemo } from "react";
import { List, type RowComponentProps } from "react-window";
import { useShallow } from "zustand/react/shallow";
import {
  countActiveMongoFilters,
  type MongoSlowQuery,
  type MongoSlowQuerySortField,
} from "../../mongo/types";
import { useMongoStore } from "../../store/mongoStore";
import { resetMongoFilters } from "../../hooks/useMongoParserWorker";
import { formatMs, formatNum, formatRatio } from "../../utils/format";
import { cn } from "../../utils/cn";

const { setActiveSlowQuery, setSlowSort } = useMongoStore.getState();

function getDurationClass(ms: number) {
  if (ms >= 5000)
    return "border-rose-600 bg-rose-600 text-white dark:border-rose-500 dark:bg-rose-500";
  if (ms >= 1000)
    return "border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-300";
  if (ms >= 500)
    return "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-300";
  return "border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200";
}

type SlowQueryRowProps = {
  queries: MongoSlowQuery[];
};

function SlowQueryRow({ index, style, queries }: RowComponentProps<SlowQueryRowProps>) {
  const q = queries[index];
  if (!q) return null;

  const handleInspect = () => {
    setActiveSlowQuery(q);
  };

  return (
    <div
      style={style}
      onClick={handleInspect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handleInspect();
        }
      }}
      role="button"
      tabIndex={0}
      aria-label={`Inspect slow query on ${q.ns}, duration ${q.durationMs}ms`}
      className={cn(
        "grid cursor-pointer grid-cols-[100px_85px_110px_1fr_80px_80px_80px_70px_110px_36px] items-center gap-x-2 border-b border-slate-100 px-4 text-[13px] hover:bg-emerald-50/40 dark:border-slate-800/70 dark:hover:bg-emerald-950/20",
      )}
    >
      <div
        className="truncate font-mono text-[11px] text-slate-500 dark:text-slate-400"
        title={q.timestamp}
      >
        {q.timestamp.length >= 19 ? q.timestamp.slice(11, 19) : q.timestamp}
      </div>
      <div>
        <span
          className={cn(
            "inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold",
            getDurationClass(q.durationMs),
          )}
        >
          {formatMs(q.durationMs)}
        </span>
      </div>
      <div className="flex flex-col min-w-0 pr-2">
        <span
          className={cn(
            "truncate text-[11px]",
            q.user && q.user !== "system"
              ? "font-semibold text-emerald-700 dark:text-emerald-300"
              : "text-slate-500 dark:text-slate-400",
          )}
          title={`User: ${q.user || "system"}${q.ctx ? ` (${q.ctx})` : ""}`}
        >
          {q.user || "system"}
        </span>
        {q.ctx && <span className="truncate font-mono text-[9px] text-slate-400">{q.ctx}</span>}
      </div>
      <div className="flex items-center gap-1.5 min-w-0 pr-3">
        <span className="truncate font-semibold text-slate-900 dark:text-slate-100" title={q.ns}>
          {q.collection}
        </span>
        <span className="shrink-0 rounded bg-slate-100 px-1 py-0.5 text-[10px] font-bold uppercase text-slate-600 dark:bg-slate-800 dark:text-slate-400">
          {q.op}
        </span>
        {q.isCollscan ? (
          <span className="flex shrink-0 items-center gap-0.5 rounded bg-amber-100 px-1 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-950/80 dark:text-amber-300">
            <Flame className="size-3" />
            COLLSCAN
          </span>
        ) : (
          <span
            className="shrink-0 rounded bg-emerald-100 px-1 py-0.5 text-[10px] font-semibold text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 truncate max-w-[120px]"
            title={q.planSummary}
          >
            {q.planSummary}
          </span>
        )}
      </div>
      <div className="text-right font-mono text-slate-700 dark:text-slate-300">
        {formatNum(q.docsExamined)}
      </div>
      <div className="text-right font-mono text-slate-600 dark:text-slate-400">
        {formatNum(q.keysExamined)}
      </div>
      <div className="text-right font-mono text-slate-600 dark:text-slate-400">
        {formatNum(q.nreturned)}
      </div>
      <div className="text-right font-mono">
        <span
          className={cn(
            q.scanRatio >= 1000
              ? "font-bold text-rose-600 dark:text-rose-400"
              : q.scanRatio >= 100
                ? "font-semibold text-amber-600 dark:text-amber-400"
                : "text-slate-600 dark:text-slate-400",
          )}
        >
          {formatRatio(q.scanRatio)}
        </span>
      </div>
      <div
        className="truncate font-mono text-[11px] text-slate-500 dark:text-slate-400 pl-2"
        title={q.remote}
      >
        {q.remote || "unknown"}
      </div>
      <div className="flex justify-center text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400">
        <ExternalLink className="size-3.5" />
      </div>
    </div>
  );
}

export function MongoSlowQueryTable() {
  const { queries, slowSortField, slowSortDirection, filters, totalSlow } = useMongoStore(
    useShallow((s) => ({
      queries: s.result?.slowQueries ?? [],
      totalSlow: s.result?.summary.slowQueryCount ?? 0,
      slowSortField: s.filters.slowSortField,
      slowSortDirection: s.filters.slowSortDirection,
      filters: s.filters,
    })),
  );

  const activeFilterCount = countActiveMongoFilters(filters);

  const sortedQueries = useMemo(() => {
    if (!queries.length) return [];
    return [...queries].sort((a, b) => {
      let cmp = 0;
      switch (slowSortField) {
        case "timestamp":
          cmp = a.epochMs - b.epochMs;
          break;
        case "docsExamined":
          cmp = a.docsExamined - b.docsExamined;
          break;
        case "keysExamined":
          cmp = a.keysExamined - b.keysExamined;
          break;
        case "nreturned":
          cmp = a.nreturned - b.nreturned;
          break;
        case "scanRatio":
          cmp = a.scanRatio - b.scanRatio;
          break;
        case "collection":
          cmp = a.collection.localeCompare(b.collection);
          break;
        case "durationMs":
        default:
          cmp = a.durationMs - b.durationMs;
          break;
      }
      return slowSortDirection === "asc" ? cmp : -cmp;
    });
  }, [queries, slowSortField, slowSortDirection]);

  const handleHeaderSort = (field: MongoSlowQuerySortField) => {
    setSlowSort(field);
  };

  const renderSortIcon = (field: MongoSlowQuerySortField) => {
    if (slowSortField !== field)
      return <ArrowUpDown className="size-3 text-slate-400 opacity-60" />;
    return slowSortDirection === "asc" ? (
      <ArrowUp className="size-3 text-emerald-600 dark:text-emerald-400" />
    ) : (
      <ArrowDown className="size-3 text-emerald-600 dark:text-emerald-400" />
    );
  };

  if (sortedQueries.length === 0) {
    return (
      <div className="flex h-64 flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center dark:border-slate-700 dark:bg-slate-900">
        <Info className="size-8 text-slate-400" />
        <p className="mt-2 text-sm font-semibold text-slate-700 dark:text-slate-300">
          No slow query occurrences match filters
        </p>
        {activeFilterCount > 0 && (
          <button
            type="button"
            data-testid="mongo-slow-empty-reset"
            onClick={() => void resetMongoFilters()}
            className="mt-3 flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-900/60"
          >
            <RotateCcw className="size-3.5" />
            <span>Reset all filters ({activeFilterCount})</span>
          </button>
        )}
      </div>
    );
  }

  const ROW_HEIGHT = 44;
  const TABLE_HEIGHT = Math.min(620, Math.max(280, sortedQueries.length * ROW_HEIGHT));

  return (
    <section className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Slow queries</h2>
        <span className="text-xs text-slate-500 tabular-nums dark:text-slate-400">
          {totalSlow > sortedQueries.length
            ? `slowest ${formatNum(sortedQueries.length)} of ${formatNum(totalSlow)}`
            : formatNum(sortedQueries.length)}
        </span>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          · select a row for the full command and plan
        </span>
      </header>
      <div className="overflow-x-auto">
        <div className="min-w-[1040px]">
          <div className="grid grid-cols-[100px_85px_110px_1fr_80px_80px_80px_70px_110px_36px] items-center gap-x-2 border-b border-slate-200 bg-slate-50 px-4 h-9 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-950/50 dark:text-slate-400">
            <button
              type="button"
              onClick={() => handleHeaderSort("timestamp")}
              className="flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-200"
            >
              <span>Time</span>
              {renderSortIcon("timestamp")}
            </button>

            <button
              type="button"
              onClick={() => handleHeaderSort("durationMs")}
              className="flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-200"
            >
              <span>Duration</span>
              {renderSortIcon("durationMs")}
            </button>

            <div className="flex items-center gap-1 text-slate-600 dark:text-slate-400">
              <span>User</span>
            </div>

            <button
              type="button"
              onClick={() => handleHeaderSort("collection")}
              className="flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-200"
            >
              <span>Collection &amp; plan</span>
              {renderSortIcon("collection")}
            </button>

            <button
              type="button"
              onClick={() => handleHeaderSort("docsExamined")}
              className="flex items-center justify-end gap-1 hover:text-slate-900 dark:hover:text-slate-200"
            >
              <span>Docs scanned</span>
              {renderSortIcon("docsExamined")}
            </button>

            <button
              type="button"
              onClick={() => handleHeaderSort("keysExamined")}
              className="flex items-center justify-end gap-1 hover:text-slate-900 dark:hover:text-slate-200"
            >
              <span>Keys scanned</span>
              {renderSortIcon("keysExamined")}
            </button>

            <button
              type="button"
              onClick={() => handleHeaderSort("nreturned")}
              className="flex items-center justify-end gap-1 hover:text-slate-900 dark:hover:text-slate-200"
            >
              <span>Returned</span>
              {renderSortIcon("nreturned")}
            </button>

            <button
              type="button"
              onClick={() => handleHeaderSort("scanRatio")}
              className="flex items-center justify-end gap-1 hover:text-slate-900 dark:hover:text-slate-200"
            >
              <span>Ratio</span>
              {renderSortIcon("scanRatio")}
            </button>

            <div className="pl-2">Client</div>
            <div />
          </div>
          <List
            rowCount={sortedQueries.length}
            rowHeight={ROW_HEIGHT}
            style={{ height: TABLE_HEIGHT }}
            rowComponent={SlowQueryRow}
            rowProps={{ queries: sortedQueries }}
          />
        </div>
      </div>
    </section>
  );
}
