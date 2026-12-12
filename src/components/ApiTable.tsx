import { createMemo, createRoot, Show } from "solid-js";
import { Dynamic } from "@solidjs/web";
import ArrowDown from "@lucide/solid/icons/arrow-down";
import ArrowUp from "@lucide/solid/icons/arrow-up";
import ArrowUpDown from "@lucide/solid/icons/arrow-up-down";
import Copy from "@lucide/solid/icons/copy";
import { EmptyNote, ghostButtonClass } from "./ui/primitives";
import { VirtualList, type VirtualListApi } from "./ui/VirtualList";
import type { AggregatedEndpoint } from "../parser";
import { EMPTY_API, analysisState, analysisStore, type ApiSortKey } from "../store/analysisStore";
import { shallowEqual } from "../store/reactive";
import { formatMs, formatNum } from "../utils/format";
import { buildApiTsv, filterApiEndpoints, sortApiEndpoints } from "../utils/exportSpreadsheet";
import { ariaBool } from "../utils/aria";
import { cn } from "../utils/cn";

const GRID =
  "grid grid-cols-[minmax(0,1fr)_76px_64px_68px_128px_68px_72px] items-center gap-x-2 px-4";

const METHOD_TONE = new Map([
  ["GET", "text-sky-700 bg-sky-50 dark:text-sky-300 dark:bg-sky-950/50"],
  ["POST", "text-emerald-700 bg-emerald-50 dark:text-emerald-300 dark:bg-emerald-950/50"],
  ["PUT", "text-amber-700 bg-amber-50 dark:text-amber-300 dark:bg-amber-950/50"],
  ["PATCH", "text-amber-700 bg-amber-50 dark:text-amber-300 dark:bg-amber-950/50"],
  ["DELETE", "text-rose-700 bg-rose-50 dark:text-rose-300 dark:bg-rose-950/50"],
]);

export function MethodBadge(props: { method: string }) {
  return (
    <span
      class={cn(
        "inline-flex w-14 shrink-0 justify-center rounded py-0.5 font-mono-data text-[10.5px] font-semibold",
        METHOD_TONE.get(props.method) ??
          "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300",
      )}
    >
      {props.method}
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

export type FilteredApi = {
  /** Every endpoint matching the filters, in result order (the table sorts separately). */
  all: AggregatedEndpoint[];
  matchedEndpoints: number;
  matchedRequests: number;
};

/**
 * Endpoints after the client-side filters, shared by the table, the charts and the filter
 * bar. Sorting is a separate memo, so a sort re-runs only the table, not the chart aggregates.
 */
export const filteredApi = createRoot(() => {
  const inputs = createMemo(
    () => {
      const f = analysisState.filters;
      return { api: analysisState.result?.api ?? EMPTY_API, methods: f.methods, query: f.query };
    },
    { equals: shallowEqual },
  );
  return createMemo((): FilteredApi => {
    const { api, methods, query } = inputs();
    const filtered = filterApiEndpoints(api, methods, query);
    let matchedRequests = 0;
    for (const row of filtered) matchedRequests += row.count;
    return { all: filtered, matchedEndpoints: filtered.length, matchedRequests };
  });
});

/** The filtered endpoints in table order. */
export const sortedApi = createRoot(() =>
  createMemo(() =>
    sortApiEndpoints(
      filteredApi().all,
      analysisState.filters.sortKey,
      analysisState.filters.sortDir,
    ),
  ),
);

/** The first `topN` of the sorted endpoints: the rows the table shows. */
export const apiTableRows = createRoot(() =>
  createMemo(() => sortedApi().slice(0, analysisState.filters.topN)),
);

function SortHeader(props: { label: string; colKey: ApiSortKey; align?: "left" | "right" }) {
  const active = () => analysisState.filters.sortKey === props.colKey;
  const dir = () => analysisState.filters.sortDir;
  return (
    <button
      type="button"
      onClick={() => handleApiSort(props.colKey)}
      aria-sort={active() ? (dir() === "asc" ? "ascending" : "descending") : undefined}
      class={cn(
        "group flex items-center gap-1 whitespace-nowrap",
        props.align === "left" ? "justify-start" : "justify-end",
        active()
          ? "text-slate-900 dark:text-white"
          : "text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white",
      )}
    >
      {props.label}
      <Dynamic
        component={active() ? (dir() === "asc" ? ArrowUp : ArrowDown) : ArrowUpDown}
        class={cn("size-3 shrink-0", !active() && "opacity-0 group-hover:opacity-60")}
        aria-hidden="true"
      />
    </button>
  );
}

const { setFilters, showToast } = analysisStore.getState();

function handleApiSort(key: ApiSortKey) {
  const { sortKey, sortDir } = analysisStore.getState().filters;
  if (sortKey === key) setFilters({ sortDir: sortDir === "asc" ? "desc" : "asc" });
  else setFilters({ sortKey: key, sortDir: key === "path" ? "asc" : "desc" });
}

export async function copyText(text: string, message: string) {
  await navigator.clipboard.writeText(text);
  showToast(message);
}

const ROW_HEIGHT = 38;

const TOP_N_MAX = 500;

function ApiRow(props: {
  row: AggregatedEndpoint;
  index: number;
  maxP95: number;
  selected: boolean;
  onSelect: (key: string | null) => void;
}) {
  const rate = () => errorRate(props.row);
  return (
    <button
      type="button"
      aria-pressed={ariaBool(props.selected)}
      data-row-index={props.index}
      onClick={() => props.onSelect(props.selected ? null : props.row.key)}
      class={cn(
        GRID,
        "h-full w-full border-b border-slate-100 text-left text-[13px] transition-colors focus-visible:outline-offset-[-2px] dark:border-slate-800/70",
        props.selected
          ? "bg-blue-50 shadow-[inset_3px_0_0_var(--color-blue-600)] dark:bg-blue-950/40 dark:shadow-[inset_3px_0_0_var(--color-blue-400)]"
          : "hover:bg-slate-50 dark:hover:bg-slate-800/40",
      )}
    >
      <span class="flex min-w-0 items-center gap-2.5">
        <MethodBadge method={props.row.method} />
        <span
          class="truncate font-mono-data text-[12.5px] text-slate-800 dark:text-slate-200"
          title={props.row.path}
        >
          {props.row.path}
        </span>
      </span>
      <span class="text-right tabular-nums text-slate-700 dark:text-slate-300">
        {formatNum(props.row.count)}
      </span>
      <span
        class={cn(
          "text-right tabular-nums",
          rate() >= 0.05
            ? "font-semibold text-rose-600 dark:text-rose-400"
            : rate() > 0
              ? "text-amber-700 dark:text-amber-400"
              : "text-slate-400 dark:text-slate-600",
        )}
        title={`${formatNum(props.row.errorCount)} errors`}
      >
        {formatRate(rate())}
      </span>
      <span class="text-right tabular-nums text-slate-600 dark:text-slate-400">
        {formatMs(props.row.avgMs)}
      </span>
      <span class="flex items-center gap-2">
        <span class="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
          <span
            class={cn("block h-full rounded-full", latencyTone(props.row.p95Ms))}
            style={{ width: `${Math.max(3, (props.row.p95Ms / props.maxP95) * 100)}%` }}
          />
        </span>
        <span class="w-14 text-right font-semibold tabular-nums text-slate-900 dark:text-white">
          {formatMs(props.row.p95Ms)}
        </span>
      </span>
      <span class="text-right tabular-nums text-slate-600 dark:text-slate-400">
        {formatMs(props.row.p99Ms)}
      </span>
      <span class="text-right tabular-nums text-slate-600 dark:text-slate-400">
        {formatMs(props.row.maxMs)}
      </span>
    </button>
  );
}

export function ApiTable(props: {
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
}) {
  const rows = apiTableRows;
  const matched = () => filteredApi().matchedEndpoints;
  const topN = () => analysisState.filters.topN;
  let list: VirtualListApi | undefined;

  // Arrow keys move the selection; the focused row follows so Enter and Escape keep working.
  const onKeyDown = (e: KeyboardEvent & { currentTarget: HTMLDivElement }) => {
    if (e.key === "Escape" && props.selectedKey) {
      props.onSelect(null);
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const all = rows();
    const current = all.findIndex((r) => r.key === props.selectedKey);
    const next =
      current < 0
        ? 0
        : Math.max(0, Math.min(all.length - 1, current + (e.key === "ArrowDown" ? 1 : -1)));
    const row = all[next];
    if (!row) return;
    const container = e.currentTarget;
    props.onSelect(row.key);
    list?.scrollToRow(next);
    requestAnimationFrame(() =>
      container.querySelector<HTMLElement>(`[data-row-index="${next}"]`)?.focus(),
    );
  };
  const maxP95 = createMemo(() => {
    let max = 1;
    for (const r of rows()) if (r.p95Ms > max) max = r.p95Ms;
    return max;
  });

  return (
    <section
      id="pm2-endpoints"
      class="flex scroll-mt-20 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
    >
      <header class="flex items-center gap-3 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
        <h2 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Endpoints</h2>
        <span class="text-xs text-slate-500 tabular-nums dark:text-slate-400">
          {rows().length < matched()
            ? `top ${formatNum(rows().length)} of ${formatNum(matched())}`
            : formatNum(matched())}
        </span>
        <button
          type="button"
          onClick={() =>
            void copyText(buildApiTsv(rows()), "Endpoint table copied; paste it into a spreadsheet")
          }
          disabled={rows().length === 0}
          class={cn(ghostButtonClass, "ml-auto h-7 text-xs")}
        >
          <Copy class="size-3.5" aria-hidden="true" />
          Copy table
        </button>
      </header>
      <Show
        when={rows().length > 0}
        fallback={<EmptyNote>No endpoints match these filters.</EmptyNote>}
      >
        <div class="overflow-x-auto" onKeyDown={onKeyDown}>
          <div class="min-w-[720px]">
            <div
              class={cn(
                GRID,
                "h-9 border-b border-slate-200 bg-slate-50 text-xs font-medium dark:border-slate-800 dark:bg-slate-950/50",
              )}
            >
              <SortHeader label="Endpoint" colKey="path" align="left" />
              <SortHeader label="Requests" colKey="count" />
              <SortHeader label="Errors" colKey="errorCount" />
              <SortHeader label="Avg" colKey="avgMs" />
              <SortHeader label="p95" colKey="p95Ms" />
              <SortHeader label="p99" colKey="p99Ms" />
              <SortHeader label="Max" colKey="maxMs" />
            </div>
            <VirtualList
              items={rows()}
              rowHeight={ROW_HEIGHT}
              height={Math.min(ROW_HEIGHT * 14, rows().length * ROW_HEIGHT)}
              api={(api) => {
                list = api;
              }}
            >
              {(row, index) => (
                <ApiRow
                  row={row()}
                  index={index}
                  maxP95={maxP95()}
                  selected={row().key === props.selectedKey}
                  onSelect={props.onSelect}
                />
              )}
            </VirtualList>
          </div>
        </div>
      </Show>
      <Show when={rows().length < matched() && topN() < TOP_N_MAX}>
        <footer class="flex items-center justify-center gap-3 border-t border-slate-100 px-4 py-2.5 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
          <span class="tabular-nums">
            {formatNum(matched() - rows().length)} more endpoints match
          </span>
          <button
            type="button"
            onClick={() => setFilters({ topN: Math.min(TOP_N_MAX, topN() + 50) })}
            class="font-semibold text-blue-600 hover:underline dark:text-blue-400"
          >
            Show {formatNum(Math.min(50, matched() - rows().length, TOP_N_MAX - topN()))} more
          </button>
        </footer>
      </Show>
    </section>
  );
}
