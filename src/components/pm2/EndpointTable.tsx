import { errorRate } from "../../pm2/endpoints";
import { createMemo, Show } from "solid-js";
import { Dynamic } from "@solidjs/web";
import { ArrowDown, ArrowUpDown, Copy } from "../ui/icons";
import { EmptyNote, ghostButtonClass } from "../ui/primitives";
import { VirtualList, type VirtualListApi } from "../ui/VirtualList";
import type { AggregatedEndpoint, ApiSortKey } from "../../pm2/types";
import { endpointRows, filteredEndpoints } from "../../store/pm2Rows";
import { copyText } from "../ui/copyText";
import { pm2State, pm2Store } from "../../store/pm2Store";
import { formatShare, formatMs, formatNum } from "../../preferences/numbers";
import { ariaBool } from "../../utils/aria";
import { cn } from "../../utils/cn";
import { MethodBadge } from "../ui/Tag";
import { rowPx } from "../ui/theme";

const GRID =
  "grid grid-cols-[minmax(0,1fr)_76px_64px_68px_128px_68px_72px] items-center gap-x-2 px-4";

function latencyTone(ms: number): string {
  if (ms >= 3000) return "bg-rose-500";
  if (ms >= 1000) return "bg-amber-500";
  if (ms >= 300) return "bg-blue-500";
  return "bg-emerald-500";
}

function buildApiTsv(rows: AggregatedEndpoint[]): string {
  const h = ["Method", "Endpoint", "Count", "Avg", "p95", "p99", "Max", "Min", "Errors"];
  return [
    h.join("\t"),
    ...rows.map((r) =>
      [
        r.method,
        r.path,
        formatNum(r.count),
        formatMs(r.avgMs),
        formatMs(r.p95Ms),
        formatMs(r.p99Ms),
        formatMs(r.maxMs),
        formatMs(r.minMs),
        formatNum(r.errorCount),
      ].join("\t"),
    ),
  ].join("\r\n");
}

function SortHeader(props: { label: string; colKey: ApiSortKey; align?: "left" | "right" }) {
  const active = () => pm2State.filters.sortKey === props.colKey;
  const dir = () => pm2State.filters.sortDir;
  return (
    <button
      type="button"
      onClick={() => handleApiSort(props.colKey)}
      aria-sort={active() ? (dir() === "asc" ? "ascending" : "descending") : undefined}
      class={cn(
        "group flex items-center gap-1 whitespace-nowrap transition-colors",
        props.align === "left" ? "justify-start" : "justify-end",
        active()
          ? "text-slate-900 dark:text-white"
          : "text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white",
      )}
    >
      {props.label}
      <Dynamic
        component={active() ? ArrowDown : ArrowUpDown}
        class={cn(
          "size-3 shrink-0 transition",
          active() ? dir() === "asc" && "rotate-180" : "opacity-0 group-hover:opacity-60",
        )}
        aria-hidden="true"
      />
    </button>
  );
}

const { setFilters } = pm2Store.getState();

function handleApiSort(key: ApiSortKey) {
  const { sortKey, sortDir } = pm2Store.getState().filters;
  if (sortKey === key) setFilters({ sortDir: sortDir === "asc" ? "desc" : "asc" });
  else setFilters({ sortKey: key, sortDir: key === "path" ? "asc" : "desc" });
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
        "h-full w-full border-b border-slate-100 text-left text-[13px] transition-[background-color] focus-visible:outline-offset-[-2px] dark:border-slate-800/70",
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
        {formatShare(props.row.errorCount, props.row.count)}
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
        <span class="min-w-14 shrink-0 text-right font-semibold tabular-nums text-slate-900 dark:text-white">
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

export function EndpointTable(props: {
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
}) {
  const matched = () => filteredEndpoints().matchedEndpoints;
  const topN = () => pm2State.filters.topN;
  let list: VirtualListApi | undefined;

  // Arrow keys move the selection; the focused row follows so Enter keeps working.
  const onKeyDown = (e: KeyboardEvent & { currentTarget: HTMLDivElement }) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const all = endpointRows();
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
    for (const r of endpointRows()) if (r.p95Ms > max) max = r.p95Ms;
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
          {endpointRows().length < matched()
            ? `top ${formatNum(endpointRows().length)} of ${formatNum(matched())}`
            : formatNum(matched())}
        </span>
        <button
          type="button"
          onClick={() =>
            void copyText(
              buildApiTsv(endpointRows()),
              "Endpoint table copied; paste it into a spreadsheet",
            )
          }
          disabled={endpointRows().length === 0}
          class={cn(ghostButtonClass, "ml-auto h-7 text-xs")}
        >
          <Copy class="size-3.5" aria-hidden="true" />
          Copy table
        </button>
      </header>
      <Show
        when={endpointRows().length > 0}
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
              items={endpointRows()}
              rowHeight={rowPx(ROW_HEIGHT)}
              height={Math.min(ROW_HEIGHT * 14, endpointRows().length * rowPx(ROW_HEIGHT))}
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
      <Show when={endpointRows().length < matched() && topN() < TOP_N_MAX}>
        <footer class="flex items-center justify-center gap-3 border-t border-slate-100 px-4 py-2.5 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
          <span class="tabular-nums">
            {formatNum(matched() - endpointRows().length)} more endpoints match
          </span>
          <button
            type="button"
            onClick={() => setFilters({ topN: Math.min(TOP_N_MAX, topN() + 50) })}
            class="font-semibold text-blue-600 hover:underline dark:text-blue-400"
          >
            Show {formatNum(Math.min(50, matched() - endpointRows().length, TOP_N_MAX - topN()))}{" "}
            more
          </button>
        </footer>
      </Show>
    </section>
  );
}
