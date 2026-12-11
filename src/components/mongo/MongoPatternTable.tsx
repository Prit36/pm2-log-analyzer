import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  Copy,
  ExternalLink,
  Flame,
  Lightbulb,
  RotateCcw,
} from "lucide-react";
import { useMemo, useState } from "react";
import { List, type RowComponentProps } from "react-window";
import { useShallow } from "zustand/react/shallow";
import {
  countActiveMongoFilters,
  type MongoQueryPattern,
  type MongoSortField,
} from "../../mongo/types";
import { useMongoStore } from "../../store/mongoStore";
import { resetMongoFilters } from "../../hooks/useMongoParserWorker";
import { formatDuration, formatMs, formatNum, formatRatio } from "../../utils/format";
import { cn } from "../../utils/cn";

const { setActiveSlowQuery, setSort, showToast } = useMongoStore.getState();

function getOpBadge(op: string) {
  switch (op) {
    case "find":
      return "bg-sky-50 text-sky-700 ring-sky-300 dark:bg-sky-950/60 dark:text-sky-300 dark:ring-sky-700";
    case "aggregate":
      return "bg-purple-50 text-purple-700 ring-purple-300 dark:bg-purple-950/60 dark:text-purple-300 dark:ring-purple-700";
    case "distinct":
      return "bg-indigo-50 text-indigo-700 ring-indigo-300 dark:bg-indigo-950/60 dark:text-indigo-300 dark:ring-indigo-700";
    case "getMore":
      return "bg-teal-50 text-teal-700 ring-teal-300 dark:bg-teal-950/60 dark:text-teal-300 dark:ring-teal-700";
    case "update":
    case "findAndModify":
      return "bg-amber-50 text-amber-700 ring-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:ring-amber-700";
    case "delete":
      return "bg-rose-50 text-rose-700 ring-rose-300 dark:bg-rose-950/60 dark:text-rose-300 dark:ring-rose-700";
    default:
      return "bg-slate-100 text-slate-700 ring-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:ring-slate-700";
  }
}

type PatternRowProps = {
  patterns: MongoQueryPattern[];
  copiedIndex: string | null;
  setCopiedIndex: (id: string | null) => void;
};

function PatternRow({
  index,
  style,
  patterns,
  copiedIndex,
  setCopiedIndex,
}: RowComponentProps<PatternRowProps>) {
  const p = patterns[index];
  if (!p) return null;

  const isCopied = copiedIndex === p.id;

  const copyIndex = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!p.indexSuggestion) return;
    void navigator.clipboard.writeText(p.indexSuggestion);
    setCopiedIndex(p.id);
    showToast(`Copied index: ${p.indexSuggestion}`);
    setTimeout(() => setCopiedIndex(null), 2000);
  };

  const handleInspect = () => {
    const { userFilter } = useMongoStore.getState().filters;
    const exampleQuery =
      userFilter !== "all" && !p.exampleQuery.user
        ? { ...p.exampleQuery, user: userFilter }
        : p.exampleQuery;
    setActiveSlowQuery(exampleQuery);
  };

  return (
    <div
      style={style}
      onClick={handleInspect}
      className={cn(
        "grid cursor-pointer grid-cols-[minmax(0,2.2fr)_80px_90px_70px_75px_75px_85px_1.6fr_40px] items-center gap-x-2 border-b border-slate-100 px-4 text-[13px] transition-colors hover:bg-emerald-50/40 dark:border-slate-800/70 dark:hover:bg-emerald-950/20",
      )}
    >
      <div className="flex min-w-0 flex-col gap-0.5 pr-2">
        <div className="flex items-center gap-1.5">
          <span
            className={cn(
              "inline-block shrink-0 rounded px-1.5 py-0.5 font-mono-data text-[10.5px] font-semibold",
              getOpBadge(p.op),
            )}
          >
            {p.op}
          </span>
          <span className="truncate font-semibold text-slate-900 dark:text-slate-100" title={p.ns}>
            {p.collection}
          </span>
          {p.isCollscan && (
            <span className="inline-flex items-center gap-0.5 rounded bg-amber-100 px-1 py-0.2 text-[10px] font-bold text-amber-800 dark:bg-amber-950/80 dark:text-amber-300">
              <Flame className="size-2.5" />
              COLLSCAN
            </span>
          )}
        </div>
        <p
          className="truncate font-mono-data text-[11.5px] text-slate-500 dark:text-slate-400"
          title={p.fingerprint}
        >
          {p.fingerprint}
        </p>
      </div>
      <div className="text-right font-medium tabular-nums text-slate-700 dark:text-slate-300">
        {formatNum(p.count)}
      </div>
      <div className="text-right font-bold tabular-nums text-slate-900 dark:text-slate-100">
        {formatDuration(p.totalDurationMs)}
      </div>
      <div className="text-right tabular-nums text-slate-600 dark:text-slate-400">
        {formatMs(p.avgDurationMs)}
      </div>
      <div className="text-right font-semibold tabular-nums text-slate-900 dark:text-white">
        {formatMs(p.p95DurationMs)}
      </div>
      <div className="text-right tabular-nums text-slate-600 dark:text-slate-400">
        {formatMs(p.maxDurationMs)}
      </div>
      <div
        className={cn(
          "text-right font-medium tabular-nums",
          p.scanRatio > 100
            ? "text-rose-600 dark:text-rose-400"
            : "text-slate-600 dark:text-slate-400",
        )}
        title={`Examined avg ${formatNum(p.avgDocsExamined)} docs to return ${p.avgReturned}`}
      >
        {formatRatio(p.scanRatio)}
      </div>
      <div className="min-w-0 px-2">
        {p.indexSuggestion ? (
          <button
            type="button"
            onClick={copyIndex}
            title={`Click to copy: ${p.indexSuggestion}`}
            className="group flex w-full items-center justify-between gap-2 rounded-md bg-slate-900 px-2 py-1 text-left font-mono-data text-[11px] text-emerald-300 hover:bg-slate-800 dark:bg-slate-950"
          >
            <span className="truncate flex-1">{p.indexSuggestion}</span>
            {isCopied ? (
              <Check className="size-3 shrink-0 text-emerald-400" />
            ) : (
              <Copy className="size-3 shrink-0 text-slate-400 group-hover:text-white" />
            )}
          </button>
        ) : (
          <span className="text-xs text-slate-400 dark:text-slate-500">uses an index</span>
        )}
      </div>
      <div className="flex justify-center text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400">
        <ExternalLink className="size-3.5" />
      </div>
    </div>
  );
}

export function MongoPatternTable() {
  const [copiedIndex, setCopiedIndex] = useState<string | null>(null);

  const { patterns, sortField, sortDirection, filters } = useMongoStore(
    useShallow((s) => ({
      patterns: s.result?.patterns ?? [],
      sortField: s.filters.sortField,
      sortDirection: s.filters.sortDirection,
      filters: s.filters,
    })),
  );

  const activeFilterCount = countActiveMongoFilters(filters);

  const sortedPatterns = useMemo(() => {
    if (!patterns.length) return [];
    return [...patterns].sort((a, b) => {
      let cmp = 0;
      switch (sortField) {
        case "count":
          cmp = a.count - b.count;
          break;
        case "avgDurationMs":
          cmp = a.avgDurationMs - b.avgDurationMs;
          break;
        case "p95DurationMs":
          cmp = a.p95DurationMs - b.p95DurationMs;
          break;
        case "maxDurationMs":
          cmp = a.maxDurationMs - b.maxDurationMs;
          break;
        case "scanRatio":
          cmp = a.scanRatio - b.scanRatio;
          break;
        case "collection":
          cmp = a.collection.localeCompare(b.collection);
          break;
        case "totalDurationMs":
        default:
          cmp = a.totalDurationMs - b.totalDurationMs;
          break;
      }
      return sortDirection === "asc" ? cmp : -cmp;
    });
  }, [patterns, sortField, sortDirection]);

  const handleHeaderSort = (field: MongoSortField) => {
    setSort(field);
  };

  const renderSortIcon = (field: MongoSortField) => {
    if (sortField !== field) return <ArrowUpDown className="size-3 text-slate-400 opacity-60" />;
    return sortDirection === "asc" ? (
      <ArrowUp className="size-3 text-slate-900 dark:text-white" />
    ) : (
      <ArrowDown className="size-3 text-slate-900 dark:text-white" />
    );
  };

  if (sortedPatterns.length === 0) {
    return (
      <div className="flex h-64 flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center dark:border-slate-700 dark:bg-slate-900">
        <Lightbulb className="size-8 text-slate-400" />
        <p className="mt-2 text-sm font-semibold text-slate-700 dark:text-slate-300">
          No query patterns found
        </p>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Try adjusting the search query, duration, or plan filters.
        </p>
        {activeFilterCount > 0 && (
          <button
            type="button"
            data-testid="mongo-pattern-empty-reset"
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

  const ROW_HEIGHT = 56;
  const TABLE_HEIGHT = Math.min(620, Math.max(280, patterns.length * ROW_HEIGHT));

  return (
    <section className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Query shapes</h2>
        <span className="text-xs text-slate-500 tabular-nums dark:text-slate-400">
          {formatNum(sortedPatterns.length)}
        </span>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          · select a row to see an example query
        </span>
      </header>
      <div className="overflow-x-auto">
        <div className="min-w-[1040px]">
          {/* Table Header */}
          <div className="grid grid-cols-[minmax(0,2.2fr)_80px_90px_70px_75px_75px_85px_1.6fr_40px] items-center gap-x-2 border-b border-slate-200 bg-slate-50 px-4 h-9 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-950/50 dark:text-slate-400">
            <button
              type="button"
              onClick={() => handleHeaderSort("collection")}
              className="flex items-center gap-1 text-left hover:text-slate-900 dark:hover:text-slate-200"
            >
              <span>Collection / query shape</span>
              {renderSortIcon("collection")}
            </button>

            <button
              type="button"
              onClick={() => handleHeaderSort("count")}
              className="flex items-center justify-end gap-1 text-right hover:text-slate-900 dark:hover:text-slate-200"
            >
              <span>Count</span>
              {renderSortIcon("count")}
            </button>

            <button
              type="button"
              onClick={() => handleHeaderSort("totalDurationMs")}
              className="flex items-center justify-end gap-1 text-right hover:text-slate-900 dark:hover:text-slate-200"
            >
              <span>Total time</span>
              {renderSortIcon("totalDurationMs")}
            </button>

            <button
              type="button"
              onClick={() => handleHeaderSort("avgDurationMs")}
              className="flex items-center justify-end gap-1 text-right hover:text-slate-900 dark:hover:text-slate-200"
            >
              <span>Avg</span>
              {renderSortIcon("avgDurationMs")}
            </button>

            <button
              type="button"
              onClick={() => handleHeaderSort("p95DurationMs")}
              className="flex items-center justify-end gap-1 text-right hover:text-slate-900 dark:hover:text-slate-200"
            >
              <span>p95</span>
              {renderSortIcon("p95DurationMs")}
            </button>

            <button
              type="button"
              onClick={() => handleHeaderSort("maxDurationMs")}
              className="flex items-center justify-end gap-1 text-right hover:text-slate-900 dark:hover:text-slate-200"
            >
              <span>Max</span>
              {renderSortIcon("maxDurationMs")}
            </button>

            <button
              type="button"
              onClick={() => handleHeaderSort("scanRatio")}
              className="flex items-center justify-end gap-1 text-right hover:text-slate-900 dark:hover:text-slate-200"
            >
              <span>Scanned ÷ returned</span>
              {renderSortIcon("scanRatio")}
            </button>

            <div>Suggested index</div>
            <div />
          </div>

          {/* Virtualized Pattern Rows */}
          <List
            rowCount={sortedPatterns.length}
            rowHeight={ROW_HEIGHT}
            style={{ height: TABLE_HEIGHT }}
            rowComponent={PatternRow}
            rowProps={{ patterns: sortedPatterns, copiedIndex, setCopiedIndex }}
          />
        </div>
      </div>
    </section>
  );
}
