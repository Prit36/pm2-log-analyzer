import { createMemo, createRoot, For, Show } from "solid-js";
import { Dynamic } from "@solidjs/web";
import ArrowDown from "@lucide/solid/icons/arrow-down";
import ArrowUpDown from "@lucide/solid/icons/arrow-up-down";
import Copy from "@lucide/solid/icons/copy";
import type { CronAggregated } from "../parser";
import {
  EMPTY_CRON,
  analysisState,
  analysisStore,
  type CronSortKey,
  type SortDirection,
} from "../store/analysisStore";
import { reaggregate } from "../hooks/useParserWorker";
import { formatDuration, formatMs, formatNum } from "../utils/format";
import { cn } from "../utils/cn";
import { EmptyNote, ghostButtonClass, MinMsField, SearchInput } from "./ui/primitives";
import { VirtualList } from "./ui/VirtualList";
import { MODE_THEME, rowPx } from "./ui/theme";

const GRID =
  "grid grid-cols-[minmax(0,1.2fr)_56px_56px_56px_64px_64px_64px_64px_64px] items-center gap-2 px-4";

const ROW_HEIGHT = 36;

function sortCronJobs(
  rows: CronAggregated[],
  sortKey: CronSortKey,
  sortDir: SortDirection = "desc",
): CronAggregated[] {
  return [...rows].sort((a, b) => {
    if (sortKey === "name")
      return sortDir === "asc" ? a.name.localeCompare(b.name) : b.name.localeCompare(a.name);
    const valA = a[sortKey] ?? (sortDir === "asc" ? Infinity : -Infinity);
    const valB = b[sortKey] ?? (sortDir === "asc" ? Infinity : -Infinity);
    const cmp = valA - valB;
    return sortDir === "asc" ? cmp : -cmp;
  });
}

function buildCronTsv(rows: CronAggregated[]): string {
  const h = [
    "Cron Job",
    "Runs",
    "Starts",
    "Fails",
    "Avg",
    "p95",
    "p99",
    "Max",
    "Min",
    "Last Run",
    "Last Duration",
  ];
  return [
    h.join("\t"),
    ...rows.map((r) =>
      [
        r.name,
        formatNum(r.runs),
        formatNum(r.starts),
        formatNum(r.fails),
        formatMs(r.avgMs),
        formatMs(r.p95Ms),
        formatMs(r.p99Ms),
        formatMs(r.maxMs),
        formatMs(r.minMs),
        r.lastRunTs ?? "-",
        r.lastDurationMs !== undefined ? formatMs(r.lastDurationMs) : "-",
      ].join("\t"),
    ),
  ].join("\r\n");
}

/** Cron jobs in table order. */
export const cronRows = createRoot(() =>
  createMemo(() =>
    sortCronJobs(
      analysisState.result?.cron ?? EMPTY_CRON,
      analysisState.filters.cronSortKey,
      analysisState.filters.cronSortDir,
    ),
  ),
);

function CronRow(props: { row: CronAggregated }) {
  const row = () => props.row;
  return (
    <div
      class={cn(
        GRID,
        "h-full border-b border-slate-100 text-[13px] hover:bg-slate-50 dark:border-slate-800/70 dark:hover:bg-slate-800/40",
      )}
    >
      <div
        class="truncate font-mono-data text-[12.5px] text-slate-800 dark:text-slate-200"
        title={row().name}
      >
        {row().name}
      </div>
      <div class="text-right tabular-nums text-slate-700 dark:text-slate-300">
        {formatNum(row().runs)}
      </div>
      <div class="text-right tabular-nums text-slate-400 dark:text-slate-500">
        {formatNum(row().starts)}
      </div>
      <div
        class={cn(
          "text-right tabular-nums",
          row().fails > 0
            ? "font-semibold text-rose-600 dark:text-rose-400"
            : "text-slate-400 dark:text-slate-600",
        )}
      >
        {formatNum(row().fails)}
      </div>
      <div
        class="text-right tabular-nums text-slate-700 dark:text-slate-300"
        title={formatMs(row().avgMs)}
      >
        {formatDuration(row().avgMs)}
      </div>
      <div
        class="text-right tabular-nums font-semibold text-blue-600 dark:text-blue-400"
        title={formatMs(row().p95Ms)}
      >
        {formatDuration(row().p95Ms)}
      </div>
      <div
        class="text-right tabular-nums text-slate-700 dark:text-slate-300"
        title={formatMs(row().p99Ms)}
      >
        {formatDuration(row().p99Ms)}
      </div>
      <div
        class="text-right tabular-nums text-slate-700 dark:text-slate-300"
        title={formatMs(row().maxMs)}
      >
        {formatDuration(row().maxMs)}
      </div>
      <div class="text-right tabular-nums text-slate-400 dark:text-slate-500">
        {row().lastDurationMs !== undefined ? formatDuration(row().lastDurationMs ?? 0) : "-"}
      </div>
    </div>
  );
}

const HEADERS: { label: string; key: CronSortKey }[] = [
  { label: "Job", key: "name" },
  { label: "Runs", key: "runs" },
  { label: "Starts", key: "starts" },
  { label: "Fails", key: "fails" },
  { label: "Avg", key: "avgMs" },
  { label: "p95", key: "p95Ms" },
  { label: "p99", key: "p99Ms" },
  { label: "Max", key: "maxMs" },
  { label: "Last", key: "lastDurationMs" },
];

function CronSortHeader(props: { label: string; colKey: CronSortKey }) {
  const active = () => analysisState.filters.cronSortKey === props.colKey;
  const dir = () => analysisState.filters.cronSortDir;
  const left = props.colKey === "name";
  return (
    <button
      type="button"
      onClick={() => handleCronSort(props.colKey)}
      class={cn(
        "group flex w-full cursor-pointer items-center gap-1 select-none transition-colors",
        left ? "justify-start text-left" : "justify-end text-right",
        active()
          ? "font-bold text-blue-600 dark:text-blue-400"
          : "text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200",
      )}
      title={`Sort by ${props.label} (${active() && dir() === "desc" ? "descending" : "ascending"})`}
    >
      <span>{props.label}</span>
      <Dynamic
        component={active() ? ArrowDown : ArrowUpDown}
        class={cn(
          "shrink-0 transition",
          active()
            ? ["size-3", dir() === "asc" && "rotate-180"]
            : "size-2.5 opacity-0 group-hover:opacity-60",
        )}
        aria-hidden="true"
      />
    </button>
  );
}

const { setFilters, showToast } = analysisStore.getState();

function handleCronSort(key: CronSortKey) {
  const { cronSortKey: currentKey, cronSortDir: currentDir } = analysisStore.getState().filters;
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

export function CronTable() {
  const rows = cronRows;
  const filters = () => analysisState.filters;
  const bodyHeight = () => Math.min(ROW_HEIGHT * 10, rows().length * rowPx(ROW_HEIGHT));

  return (
    <section
      id="pm2-cron"
      class="scroll-mt-20 overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
    >
      <div class="flex flex-wrap items-center gap-2 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
        <h2 class="mr-auto text-sm font-semibold text-slate-900 dark:text-slate-100">
          Cron jobs{" "}
          <span class="ml-1 text-xs font-normal text-slate-500 tabular-nums dark:text-slate-400">
            {formatNum(rows().length)}
          </span>
        </h2>
        <div class="flex flex-wrap items-center gap-2">
          <SearchInput
            label="Filter cron jobs by name"
            placeholder="Filter jobs"
            value={filters().cronQuery}
            onInput={(cronQuery) => {
              setFilters({ cronQuery });
              void reaggregate();
            }}
            ring={MODE_THEME.pm2.ring}
            class="w-44"
          />
          <MinMsField
            label="Minimum run duration in milliseconds"
            value={filters().cronMinMs}
            onChange={(cronMinMs) => {
              setFilters({ cronMinMs });
              void reaggregate();
            }}
          />
          <label class={cn(ghostButtonClass, "cursor-pointer")}>
            <input
              type="checkbox"
              checked={filters().cronShowFailedOnly}
              onChange={(e) => {
                setFilters({ cronShowFailedOnly: e.currentTarget.checked });
                void reaggregate();
              }}
            />
            Failures only
          </label>
          <button
            type="button"
            onClick={() => void copyCronTsv(rows())}
            disabled={rows().length === 0}
            class={cn(ghostButtonClass, "h-8 text-xs")}
          >
            <Copy class="size-3.5" aria-hidden="true" />
            Copy table
          </button>
        </div>
      </div>
      <Show
        when={rows().length > 0}
        fallback={<EmptyNote>No cron jobs match these filters.</EmptyNote>}
      >
        <div class="overflow-x-auto">
          <div class="min-w-[680px]">
            <div
              class={cn(
                GRID,
                "h-9 border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-950/50 dark:text-slate-400",
              )}
            >
              <For each={HEADERS}>{(h) => <CronSortHeader label={h.label} colKey={h.key} />}</For>
            </div>
            <VirtualList
              items={rows()}
              rowHeight={rowPx(ROW_HEIGHT)}
              height={bodyHeight()}
              overscan={8}
            >
              {(row) => <CronRow row={row()} />}
            </VirtualList>
          </div>
        </div>
      </Show>
    </section>
  );
}
