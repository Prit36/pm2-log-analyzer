import { useMemo, type KeyboardEvent } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, Copy } from "lucide-react";
import { EmptyNote, ghostButtonClass } from "./ui/primitives";
import { List, useListRef, type RowComponentProps } from "react-window";
import { useShallow } from "zustand/react/shallow";
import type { AggregatedEndpoint } from "../parser";
import { EMPTY_API, useAnalysisStore, type ApiSortKey } from "../store/analysisStore";
import { formatMs, formatNum } from "../utils/format";
import { buildApiTsv, filterApiEndpoints, sortApiEndpoints } from "../utils/exportSpreadsheet";
import { cn } from "../utils/cn";

type RowProps = {
  rows: AggregatedEndpoint[];
  maxP95: number;
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
};

const GRID =
  "grid grid-cols-[minmax(0,1fr)_76px_64px_68px_128px_68px_72px] items-center gap-x-2 px-4";

const METHOD_TONE = new Map([
  ["GET", "text-sky-700 bg-sky-50 dark:text-sky-300 dark:bg-sky-950/50"],
  ["POST", "text-emerald-700 bg-emerald-50 dark:text-emerald-300 dark:bg-emerald-950/50"],
  ["PUT", "text-amber-700 bg-amber-50 dark:text-amber-300 dark:bg-amber-950/50"],
  ["PATCH", "text-amber-700 bg-amber-50 dark:text-amber-300 dark:bg-amber-950/50"],
  ["DELETE", "text-rose-700 bg-rose-50 dark:text-rose-300 dark:bg-rose-950/50"],
]);

export function MethodBadge({ method }: { method: string }) {
  return (
    <span
      className={cn(
        "inline-flex w-14 shrink-0 justify-center rounded py-0.5 font-mono-data text-[10.5px] font-semibold",
        METHOD_TONE.get(method) ??
          "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300",
      )}
    >
      {method}
    </span>
  );
}

function latencyTone(ms: number): string {
  if (ms >= 3000) return "bg-rose-500";
  if (ms >= 1000) return "bg-amber-500";
  if (ms >= 300) return "bg-blue-500";
  return "bg-emerald-500";
}

export function errorRate(row: AggregatedEndpoint): number {
  return row.count > 0 ? row.errorCount / row.count : 0;
}

export function formatRate(rate: number): string {
  if (rate === 0) return "0%";
  const v = rate * 100;
  return `${v < 0.1 ? "<0.1" : v.toFixed(v >= 10 ? 0 : 1)}%`;
}

function ApiRow({
  index,
  style,
  rows,
  maxP95,
  selectedKey,
  onSelect,
}: RowComponentProps<RowProps>) {
  const row = rows[index];
  if (!row) return null;
  const selected = row.key === selectedKey;
  const rate = errorRate(row);

  return (
    <div style={style}>
      <button
        type="button"
        aria-pressed={selected}
        data-row-index={index}
        onClick={() => onSelect(selected ? null : row.key)}
        className={cn(
          GRID,
          "h-full w-full border-b border-slate-100 text-left text-[13px] transition-colors focus-visible:outline-offset-[-2px] dark:border-slate-800/70",
          selected
            ? "bg-blue-50 shadow-[inset_3px_0_0_var(--color-blue-600)] dark:bg-blue-950/40 dark:shadow-[inset_3px_0_0_var(--color-blue-400)]"
            : "hover:bg-slate-50 dark:hover:bg-slate-800/40",
        )}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <MethodBadge method={row.method} />
          <span
            className="truncate font-mono-data text-[12.5px] text-slate-800 dark:text-slate-200"
            title={row.path}
          >
            {row.path}
          </span>
        </span>
        <span className="text-right tabular-nums text-slate-700 dark:text-slate-300">
          {formatNum(row.count)}
        </span>
        <span
          className={cn(
            "text-right tabular-nums",
            rate >= 0.05
              ? "font-semibold text-rose-600 dark:text-rose-400"
              : rate > 0
                ? "text-amber-700 dark:text-amber-400"
                : "text-slate-400 dark:text-slate-600",
          )}
          title={`${formatNum(row.errorCount)} errors`}
        >
          {formatRate(rate)}
        </span>
        <span className="text-right tabular-nums text-slate-600 dark:text-slate-400">
          {formatMs(row.avgMs)}
        </span>
        <span className="flex items-center gap-2">
          <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
            <span
              className={cn("block h-full rounded-full", latencyTone(row.p95Ms))}
              style={{ width: `${Math.max(3, (row.p95Ms / maxP95) * 100)}%` }}
            />
          </span>
          <span className="w-14 text-right font-semibold tabular-nums text-slate-900 dark:text-white">
            {formatMs(row.p95Ms)}
          </span>
        </span>
        <span className="text-right tabular-nums text-slate-600 dark:text-slate-400">
          {formatMs(row.p99Ms)}
        </span>
        <span className="text-right tabular-nums text-slate-600 dark:text-slate-400">
          {formatMs(row.maxMs)}
        </span>
      </button>
    </div>
  );
}

export type FilteredApi = {
  /** Every endpoint matching the filters, in table order. */
  all: AggregatedEndpoint[];
  /** The first `topN` of `all`, shown in the table. */
  rows: AggregatedEndpoint[];
  matchedEndpoints: number;
  matchedRequests: number;
};

export function useFilteredApiRows(): FilteredApi {
  const { api, methods, query, sortKey, sortDir, topN } = useAnalysisStore(
    useShallow((s) => ({
      api: s.result?.api ?? EMPTY_API,
      methods: s.filters.methods,
      query: s.filters.query,
      sortKey: s.filters.sortKey,
      sortDir: s.filters.sortDir,
      topN: s.filters.topN,
    })),
  );

  return useMemo(() => {
    const filtered = filterApiEndpoints(api, methods, query);
    const sorted = sortApiEndpoints(filtered, sortKey, sortDir);
    let matchedRequests = 0;
    for (const row of filtered) matchedRequests += row.count;
    return {
      all: sorted,
      rows: sorted.slice(0, topN),
      matchedEndpoints: filtered.length,
      matchedRequests,
    };
  }, [api, methods, query, sortKey, sortDir, topN]);
}

function SortHeader({
  label,
  colKey,
  sortKey,
  sortDir,
  align = "right",
}: {
  label: string;
  colKey: ApiSortKey;
  sortKey: ApiSortKey;
  sortDir: "asc" | "desc";
  align?: "left" | "right";
}) {
  const active = sortKey === colKey;
  const Icon = active ? (sortDir === "asc" ? ArrowUp : ArrowDown) : ArrowUpDown;
  return (
    <button
      type="button"
      onClick={() => handleApiSort(colKey)}
      aria-sort={active ? (sortDir === "asc" ? "ascending" : "descending") : undefined}
      className={cn(
        "group flex items-center gap-1 whitespace-nowrap",
        align === "right" ? "justify-end" : "justify-start",
        active
          ? "text-slate-900 dark:text-white"
          : "text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white",
      )}
    >
      {label}
      <Icon
        className={cn("size-3 shrink-0", !active && "opacity-0 group-hover:opacity-60")}
        aria-hidden
      />
    </button>
  );
}

const { setFilters, showToast } = useAnalysisStore.getState();

function handleApiSort(key: ApiSortKey) {
  const { sortKey, sortDir } = useAnalysisStore.getState().filters;
  if (sortKey === key) setFilters({ sortDir: sortDir === "asc" ? "desc" : "asc" });
  else setFilters({ sortKey: key, sortDir: key === "path" ? "asc" : "desc" });
}

export async function copyText(text: string, message: string) {
  await navigator.clipboard.writeText(text);
  showToast(message);
}

const ROW_HEIGHT = 38;

const TOP_N_MAX = 500;

export function ApiTable({
  rows,
  matched,
  selectedKey,
  onSelect,
}: {
  rows: AggregatedEndpoint[];
  matched: number;
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
}) {
  const { sortKey, sortDir, topN } = useAnalysisStore(
    useShallow((s) => ({
      sortKey: s.filters.sortKey,
      sortDir: s.filters.sortDir,
      topN: s.filters.topN,
    })),
  );
  const listRef = useListRef(null);

  // Arrow keys move the selection; the focused row follows so Enter and Escape keep working.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && selectedKey) {
      onSelect(null);
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const current = rows.findIndex((r) => r.key === selectedKey);
    const next =
      current < 0
        ? 0
        : Math.max(0, Math.min(rows.length - 1, current + (e.key === "ArrowDown" ? 1 : -1)));
    const row = rows[next];
    if (!row) return;
    const container = e.currentTarget;
    onSelect(row.key);
    listRef.current?.scrollToRow({ index: next, align: "auto" });
    requestAnimationFrame(() =>
      container.querySelector<HTMLElement>(`[data-row-index="${next}"]`)?.focus(),
    );
  };
  const maxP95 = useMemo(() => Math.max(1, ...rows.map((r) => r.p95Ms)), [rows]);
  const height = Math.min(ROW_HEIGHT * 14, rows.length * ROW_HEIGHT);

  return (
    <section
      id="pm2-endpoints"
      className="flex scroll-mt-20 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
    >
      <header className="flex items-center gap-3 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Endpoints</h2>
        <span className="text-xs text-slate-500 tabular-nums dark:text-slate-400">
          {rows.length < matched
            ? `top ${formatNum(rows.length)} of ${formatNum(matched)}`
            : formatNum(matched)}
        </span>
        <button
          type="button"
          onClick={() =>
            void copyText(buildApiTsv(rows), "Endpoint table copied; paste it into a spreadsheet")
          }
          disabled={rows.length === 0}
          className={cn(ghostButtonClass, "ml-auto h-7 text-xs")}
        >
          <Copy className="size-3.5" aria-hidden />
          Copy table
        </button>
      </header>
      {rows.length === 0 ? (
        <EmptyNote>No endpoints match these filters.</EmptyNote>
      ) : (
        <div className="overflow-x-auto" onKeyDown={onKeyDown}>
          <div className="min-w-[720px]">
            <div
              className={cn(
                GRID,
                "h-9 border-b border-slate-200 bg-slate-50 text-xs font-medium dark:border-slate-800 dark:bg-slate-950/50",
              )}
            >
              <SortHeader
                label="Endpoint"
                colKey="path"
                sortKey={sortKey}
                sortDir={sortDir}
                align="left"
              />
              <SortHeader label="Requests" colKey="count" sortKey={sortKey} sortDir={sortDir} />
              <SortHeader label="Errors" colKey="errorCount" sortKey={sortKey} sortDir={sortDir} />
              <SortHeader label="Avg" colKey="avgMs" sortKey={sortKey} sortDir={sortDir} />
              <SortHeader label="p95" colKey="p95Ms" sortKey={sortKey} sortDir={sortDir} />
              <SortHeader label="p99" colKey="p99Ms" sortKey={sortKey} sortDir={sortDir} />
              <SortHeader label="Max" colKey="maxMs" sortKey={sortKey} sortDir={sortDir} />
            </div>
            <List
              listRef={listRef}
              rowCount={rows.length}
              rowHeight={ROW_HEIGHT}
              style={{ height }}
              rowComponent={ApiRow}
              rowProps={{ rows, maxP95, selectedKey, onSelect }}
            />
          </div>
        </div>
      )}
      {rows.length < matched && topN < TOP_N_MAX && (
        <footer className="flex items-center justify-center gap-3 border-t border-slate-100 px-4 py-2.5 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
          <span className="tabular-nums">
            {formatNum(matched - rows.length)} more endpoints match
          </span>
          <button
            type="button"
            onClick={() => setFilters({ topN: Math.min(TOP_N_MAX, topN + 50) })}
            className="font-semibold text-blue-600 hover:underline dark:text-blue-400"
          >
            Show {formatNum(Math.min(50, matched - rows.length, TOP_N_MAX - topN))} more
          </button>
        </footer>
      )}
    </section>
  );
}
