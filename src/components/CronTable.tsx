import { useMemo } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, Copy } from "lucide-react";
import { List, type RowComponentProps } from "react-window";
import { useShallow } from "zustand/react/shallow";
import type { CronAggregated } from "../parser";
import { EMPTY_CRON, useAnalysisStore, type CronSortKey } from "../store/analysisStore";
import { reaggregate } from "../hooks/useParserWorker";
import { formatDuration, formatMs, formatNum } from "../utils/format";
import { buildCronTsv, sortCronJobs } from "../utils/exportSpreadsheet";
import { cn } from "../utils/cn";
import { EmptyNote, ghostButtonClass, inputClass } from "./ui/primitives";
import { MODE_THEME } from "./ui/theme";

const fieldClass = cn(inputClass, MODE_THEME.pm2.ring);

type CronRowProps = { rows: CronAggregated[] };

function CronRow({ index, style, rows }: RowComponentProps<CronRowProps>) {
  const row = rows[index];
  if (!row) return null;

  return (
    <div
      style={style}
      className={cn(
        "grid grid-cols-[minmax(0,1.2fr)_56px_56px_56px_64px_64px_64px_64px_64px] items-center gap-2 border-b border-slate-100 px-4 text-[13px] hover:bg-slate-50 dark:border-slate-800/70 dark:hover:bg-slate-800/40",
      )}
    >
      <div
        className="truncate font-mono-data text-[12.5px] text-slate-800 dark:text-slate-200"
        title={row.name}
      >
        {row.name}
      </div>
      <div className="text-right tabular-nums text-slate-700 dark:text-slate-300">
        {formatNum(row.runs)}
      </div>
      <div className="text-right tabular-nums text-slate-400 dark:text-slate-500">
        {formatNum(row.starts)}
      </div>
      <div
        className={cn(
          "text-right tabular-nums",
          row.fails > 0
            ? "font-semibold text-rose-600 dark:text-rose-400"
            : "text-slate-400 dark:text-slate-600",
        )}
      >
        {formatNum(row.fails)}
      </div>
      <div
        className="text-right tabular-nums text-slate-700 dark:text-slate-300"
        title={formatMs(row.avgMs)}
      >
        {formatDuration(row.avgMs)}
      </div>
      <div
        className="text-right tabular-nums font-semibold text-blue-600 dark:text-blue-400"
        title={formatMs(row.p95Ms)}
      >
        {formatDuration(row.p95Ms)}
      </div>
      <div
        className="text-right tabular-nums text-slate-700 dark:text-slate-300"
        title={formatMs(row.p99Ms)}
      >
        {formatDuration(row.p99Ms)}
      </div>
      <div
        className="text-right tabular-nums text-slate-700 dark:text-slate-300"
        title={formatMs(row.maxMs)}
      >
        {formatDuration(row.maxMs)}
      </div>
      <div className="text-right tabular-nums text-slate-400 dark:text-slate-500">
        {row.lastDurationMs !== undefined ? formatDuration(row.lastDurationMs) : "-"}
      </div>
    </div>
  );
}

export function useFilteredCronRows(): CronAggregated[] {
  const { cron, sortKey, sortDir } = useAnalysisStore(
    useShallow((s) => ({
      cron: s.result?.cron ?? EMPTY_CRON,
      sortKey: s.filters.cronSortKey,
      sortDir: s.filters.cronSortDir,
    })),
  );
  return useMemo(() => {
    return sortCronJobs(cron, sortKey, sortDir);
  }, [cron, sortKey, sortDir]);
}

function CronSortHeader({
  label,
  colKey,
  currentKey,
  currentDir,
  onSort,
  align = "right",
}: {
  label: string;
  colKey: CronSortKey;
  currentKey: CronSortKey;
  currentDir: "asc" | "desc";
  onSort: (key: CronSortKey) => void;
  align?: "left" | "right";
}) {
  const isActive = currentKey === colKey;
  return (
    <button
      type="button"
      onClick={() => onSort(colKey)}
      className={cn(
        "group flex w-full items-center gap-1 cursor-pointer select-none transition-colors",
        align === "right" ? "justify-end text-right" : "justify-start text-left",
        isActive
          ? "font-bold text-blue-600 dark:text-blue-400"
          : "text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200",
      )}
      title={`Sort by ${label} (${isActive && currentDir === "desc" ? "descending" : "ascending"})`}
    >
      <span>{label}</span>
      {isActive ? (
        currentDir === "asc" ? (
          <ArrowUp className="size-3 shrink-0" aria-hidden />
        ) : (
          <ArrowDown className="size-3 shrink-0" aria-hidden />
        )
      ) : (
        <ArrowUpDown
          className="size-2.5 shrink-0 opacity-0 group-hover:opacity-60 transition-opacity"
          aria-hidden
        />
      )}
    </button>
  );
}

const { setFilters, showToast } = useAnalysisStore.getState();

function handleCronSort(key: CronSortKey) {
  const { cronSortKey: currentKey, cronSortDir: currentDir } = useAnalysisStore.getState().filters;
  if (currentKey === key) {
    setFilters({ cronSortDir: currentDir === "asc" ? "desc" : "asc" });
  } else {
    setFilters({
      cronSortKey: key,
      cronSortDir: key === "name" ? "asc" : "desc",
    });
  }
}

async function copyCronTsv(rows: CronAggregated[]) {
  if (rows.length === 0) return;
  await navigator.clipboard.writeText(buildCronTsv(rows));
  showToast("Cron table copied — paste into Excel");
}

export function CronTable({ rows }: { rows: CronAggregated[] }) {
  const { cronQuery, cronMinMs, cronShowFailedOnly, cronSortKey, cronSortDir } = useAnalysisStore(
    useShallow((s) => ({
      cronQuery: s.filters.cronQuery,
      cronMinMs: s.filters.cronMinMs,
      cronShowFailedOnly: s.filters.cronShowFailedOnly,
      cronSortKey: s.filters.cronSortKey,
      cronSortDir: s.filters.cronSortDir,
    })),
  );

  const height = Math.min(36 * 10 + 36, rows.length * 36 + 36);

  return (
    <section
      id="pm2-cron"
      className="scroll-mt-20 overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
        <h2 className="mr-auto text-sm font-semibold text-slate-900 dark:text-slate-100">
          Cron jobs{" "}
          <span className="ml-1 text-xs font-normal text-slate-500 tabular-nums dark:text-slate-400">
            {formatNum(rows.length)}
          </span>
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            value={cronQuery}
            onChange={(e) => {
              setFilters({ cronQuery: e.target.value });
              void reaggregate();
            }}
            placeholder="Filter jobs"
            aria-label="Filter cron jobs by name"
            className={cn(fieldClass, "w-40")}
          />
          <input
            type="number"
            min={0}
            value={cronMinMs || ""}
            onChange={(e) => {
              setFilters({ cronMinMs: Math.max(0, Number(e.target.value) || 0) });
              void reaggregate();
            }}
            title="Minimum run duration (ms)"
            aria-label="Minimum run duration in milliseconds"
            className={cn(fieldClass, "w-24")}
            placeholder="Min ms"
          />
          <label className="flex h-8 items-center gap-1.5 rounded-md px-2 text-[13px] text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800">
            <input
              type="checkbox"
              checked={cronShowFailedOnly}
              onChange={(e) => {
                setFilters({ cronShowFailedOnly: e.target.checked });
                void reaggregate();
              }}
            />
            Failures only
          </label>
          <button
            type="button"
            onClick={() => void copyCronTsv(rows)}
            disabled={rows.length === 0}
            className={cn(ghostButtonClass, "h-8 text-xs")}
          >
            <Copy className="size-3.5" aria-hidden />
            Copy table
          </button>
        </div>
      </div>
      {rows.length === 0 ? (
        <EmptyNote>No cron jobs match these filters.</EmptyNote>
      ) : (
        <div className="overflow-x-auto">
          <div className="min-w-[680px]" style={{ height }}>
            <div className="grid grid-cols-[minmax(0,1.2fr)_56px_56px_56px_64px_64px_64px_64px_64px] items-center gap-2 border-b border-slate-200 bg-slate-50 px-4 h-9 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-950/50 dark:text-slate-400">
              <CronSortHeader
                label="Job"
                colKey="name"
                currentKey={cronSortKey}
                currentDir={cronSortDir}
                onSort={handleCronSort}
                align="left"
              />
              <CronSortHeader
                label="Runs"
                colKey="runs"
                currentKey={cronSortKey}
                currentDir={cronSortDir}
                onSort={handleCronSort}
              />
              <CronSortHeader
                label="Starts"
                colKey="starts"
                currentKey={cronSortKey}
                currentDir={cronSortDir}
                onSort={handleCronSort}
              />
              <CronSortHeader
                label="Fails"
                colKey="fails"
                currentKey={cronSortKey}
                currentDir={cronSortDir}
                onSort={handleCronSort}
              />
              <CronSortHeader
                label="Avg"
                colKey="avgMs"
                currentKey={cronSortKey}
                currentDir={cronSortDir}
                onSort={handleCronSort}
              />
              <CronSortHeader
                label="p95"
                colKey="p95Ms"
                currentKey={cronSortKey}
                currentDir={cronSortDir}
                onSort={handleCronSort}
              />
              <CronSortHeader
                label="p99"
                colKey="p99Ms"
                currentKey={cronSortKey}
                currentDir={cronSortDir}
                onSort={handleCronSort}
              />
              <CronSortHeader
                label="Max"
                colKey="maxMs"
                currentKey={cronSortKey}
                currentDir={cronSortDir}
                onSort={handleCronSort}
              />
              <CronSortHeader
                label="Last"
                colKey="lastDurationMs"
                currentKey={cronSortKey}
                currentDir={cronSortDir}
                onSort={handleCronSort}
              />
            </div>
            <div style={{ height: height - 36 }}>
              <List
                rowComponent={CronRow}
                rowCount={rows.length}
                rowHeight={36}
                rowProps={{ rows }}
                overscanCount={8}
                style={{ height: "100%", width: "100%" }}
              />
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
