import { createMemo, For, Show } from "solid-js";
import { Dynamic } from "@solidjs/web";
import ArrowDown from "@lucide/solid/icons/arrow-down";
import ArrowUp from "@lucide/solid/icons/arrow-up";
import Copy from "@lucide/solid/icons/copy";
import Filter from "@lucide/solid/icons/funnel";
import { nginxState, nginxStore } from "../../store/nginxStore";
import type { NginxEndpoint, NginxMetric, NginxResult, NginxSortKey } from "../../nginx/types";
import { formatBytes, formatNum } from "../../utils/format";
import { cn } from "../../utils/cn";
import { ariaBool } from "../../utils/aria";
import { VirtualList } from "../ui/VirtualList";
import { updateNginxFilters } from "./NginxFilterBar";
import { errorTone, latency, panelClass, percent } from "./nginxUi";

const { showToast } = nginxStore.getState();
export function getMethodClass(method: string): string {
  switch (method) {
    case "GET":
      return "bg-sky-50 text-sky-700 ring-sky-200 dark:border dark:border-sky-600/60 dark:bg-[#062238] dark:text-[#38bdf8]";
    case "POST":
      return "bg-emerald-50 text-emerald-700 ring-emerald-200 dark:border dark:border-emerald-600/60 dark:bg-[#06261c] dark:text-[#34d399]";
    case "PUT":
    case "PATCH":
      return "bg-amber-50 text-amber-700 ring-amber-200 dark:border dark:border-amber-600/60 dark:bg-[#381a06] dark:text-[#fbbf24]";
    case "DELETE":
      return "bg-rose-50 text-rose-700 ring-rose-200 dark:border dark:border-rose-600/60 dark:bg-[#3d0818] dark:text-[#fb7185]";
    default:
      return "bg-slate-50 text-slate-600 ring-slate-200 dark:border dark:border-slate-700/60 dark:bg-slate-900 dark:text-slate-400";
  }
}

function endpointGrid(timed: boolean): string {
  return cn(
    "grid items-center gap-2 px-4",
    timed
      ? "grid-cols-[minmax(200px,1fr)_100px_80px_56px_56px_56px_56px_64px]"
      : "grid-cols-[minmax(280px,1fr)_110px_110px_100px]",
  );
}
const columns: { label: string; key: NginxSortKey | null; title?: string }[] = [
  { label: "Endpoint", key: "path" },
  { label: "Requests", key: "count" },
  { label: "Errors", key: "errorCount", title: "4xx + 5xx responses" },
  { label: "Avg", key: "avgMs" },
  { label: "p95", key: "p95Ms" },
  { label: "p99", key: "p99Ms" },
  { label: "Max", key: "maxMs" },
  { label: "Body", key: "bodyBytes", title: "body_bytes_sent" },
];
const presets: { label: string; key: NginxSortKey }[] = [
  { label: "Most requests", key: "count" },
  { label: "Slowest p95", key: "p95Ms" },
  { label: "Most errors", key: "errorCount" },
  { label: "Most bytes", key: "bodyBytes" },
];
const rowLimits = [25, 50, 100, 250, 500];

export async function copyNginxPath(path: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(path);
    showToast("Endpoint copied");
  } catch {
    showToast("Clipboard access is unavailable");
  }
}

/** Narrows every report to one endpoint, keeping any exact client (`ip:`) filter. */
export function filterNginxEndpoint(path: string): void {
  const clients = nginxStore
    .getState()
    .filters.query.split(/\s+/)
    .filter((part) => part.toLowerCase().startsWith("ip:"));
  updateNginxFilters({ query: [...clients, path].join(" ") });
}

export function sortNginxEndpoints(sortKey: NginxSortKey): void {
  const filters = nginxStore.getState().filters;
  updateNginxFilters({
    sortKey,
    sortDir: filters.sortKey === sortKey && filters.sortDir === "desc" ? "asc" : "desc",
  });
}

const ROW_HEIGHT = 36;

function EndpointRow(props: {
  row: NginxEndpoint;
  metric: NginxMetric;
  maxCount: number;
  timed: boolean;
}) {
  const row = () => props.row;
  const time = () => (props.metric === "request" ? row().requestTime : row().upstreamTime);
  const timedTitle = () =>
    `${formatNum(time().count)} / ${formatNum(row().count)} requests timed (${percent(time().count, row().count)})`;
  return (
    <div
      role="row"
      class={`${endpointGrid(props.timed)} group/row h-full border-b border-slate-100 text-[13px] tabular-nums text-slate-700 hover:bg-violet-50/40 dark:border-slate-800 dark:text-slate-200 dark:hover:bg-violet-950/20`}
    >
      <div role="cell" class="flex min-w-0 items-center gap-2">
        <span
          class={cn(
            "inline-block w-11 shrink-0 rounded py-0.5 text-center text-[10px] font-bold uppercase tracking-wide ring-1 dark:ring-0",
            getMethodClass(row().method),
          )}
        >
          {row().method}
        </span>
        <button
          type="button"
          title={`Filter the dashboard to ${row().path}`}
          onClick={() => filterNginxEndpoint(row().path)}
          class="min-w-0 truncate text-left font-mono-data text-[11px] text-slate-800 hover:text-violet-600 hover:underline dark:text-slate-200 dark:hover:text-violet-400"
        >
          {row().path}
        </button>
        <span class="flex shrink-0 items-center opacity-0 group-hover/row:opacity-100 focus-within:opacity-100">
          <button
            type="button"
            title="Filter to this endpoint"
            aria-label={`Filter to ${row().path}`}
            onClick={() => filterNginxEndpoint(row().path)}
            class="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-violet-700 dark:hover:bg-slate-800 dark:hover:text-violet-300"
          >
            <Filter class="size-3" aria-hidden="true" />
          </button>
          <button
            type="button"
            title="Copy path"
            aria-label={`Copy ${row().path}`}
            onClick={() => void copyNginxPath(row().path)}
            class="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-violet-700 dark:hover:bg-slate-800 dark:hover:text-violet-300"
          >
            <Copy class="size-3" aria-hidden="true" />
          </button>
        </span>
      </div>
      <div role="cell" class="flex items-center justify-end gap-2">
        <span class="h-1.5 w-10 shrink-0 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
          <span
            class="block h-full rounded-full bg-violet-400"
            style={{
              width: `${props.maxCount > 0 ? Math.max(4, (row().count * 100) / props.maxCount) : 0}%`,
            }}
          />
        </span>
        <span>{formatNum(row().count)}</span>
      </div>
      <div role="cell" class="text-right">
        <Show
          when={row().errorCount > 0}
          fallback={<span class="text-slate-300 dark:text-slate-600">0</span>}
        >
          <span>{formatNum(row().errorCount)}</span>{" "}
          <span class={cn("text-[10px] font-semibold", errorTone(row().errorCount, row().count))}>
            {percent(row().errorCount, row().count)}
          </span>
        </Show>
      </div>
      <Show when={props.timed}>
        <div role="cell" class="text-right" title={timedTitle()}>
          {latency(time().avgMs)}
        </div>
        <div
          role="cell"
          class="text-right font-semibold text-violet-700 dark:text-violet-300"
          title={timedTitle()}
        >
          {latency(time().p95Ms)}
        </div>
        <div role="cell" class="text-right" title={timedTitle()}>
          {latency(time().p99Ms)}
        </div>
        <div role="cell" class="text-right" title={timedTitle()}>
          {latency(time().maxMs)}
        </div>
      </Show>
      <div role="cell" class="text-right text-slate-500 dark:text-slate-400">
        {formatBytes(row().bodyBytes)}
      </div>
    </div>
  );
}

const UNTIMED_KEYS: (NginxSortKey | null)[] = ["path", "count", "errorCount", "bodyBytes"];

export function NginxEndpointTable(props: { result: NginxResult; metric: NginxMetric }) {
  const filters = () => nginxState.filters;
  const timed = () =>
    (props.metric === "request"
      ? props.result.summary.requestTime
      : props.result.summary.upstreamTime
    ).count > 0;
  const visibleColumns = () =>
    timed() ? columns : columns.filter((column) => UNTIMED_KEYS.includes(column.key));
  const maxCount = createMemo(() =>
    props.result.endpoints.reduce((max, row) => Math.max(max, row.count), 0),
  );
  const limits = () => {
    const topN = filters().topN;
    return rowLimits.includes(topN) ? rowLimits : [topN, ...rowLimits];
  };
  return (
    <section class={panelClass}>
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
        <h2 class="text-sm font-semibold text-slate-900 dark:text-slate-100">
          Endpoints{" "}
          <span class="ml-1 text-xs font-normal text-slate-500 tabular-nums dark:text-slate-400">
            {props.result.endpointCount > props.result.endpoints.length
              ? `${formatNum(props.result.endpoints.length)} of ${formatNum(props.result.endpointCount)}`
              : formatNum(props.result.endpoints.length)}
          </span>
        </h2>
        <fieldset
          disabled={nginxState.isParsing}
          class="flex flex-wrap items-center gap-2 text-xs text-slate-500 disabled:opacity-50 dark:text-slate-400"
        >
          <div role="group" aria-label="Sort endpoints" class="flex flex-wrap gap-1">
            <For each={presets.filter((preset) => timed() || preset.key !== "p95Ms")}>
              {(preset) => (
                <button
                  type="button"
                  aria-pressed={ariaBool(filters().sortKey === preset.key)}
                  onClick={() => updateNginxFilters({ sortKey: preset.key, sortDir: "desc" })}
                  class={cn(
                    "rounded-md px-2 py-0.5 text-xs font-medium transition-colors",
                    filters().sortKey === preset.key
                      ? "bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-300"
                      : "text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800",
                  )}
                >
                  {preset.label}
                </button>
              )}
            </For>
          </div>
          <label class="flex items-center gap-1">
            Show
            <select
              aria-label="Endpoint row limit"
              class="h-7 rounded-md border border-slate-200 bg-white px-1.5 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
              value={filters().topN}
              onChange={(event) => updateNginxFilters({ topN: Number(event.currentTarget.value) })}
            >
              <For each={limits()}>{(limit) => <option value={limit}>{limit}</option>}</For>
            </select>
          </label>
        </fieldset>
      </div>
      <div class="overflow-x-auto" role="table" aria-label="Nginx endpoints">
        <div class={timed() ? "min-w-[750px]" : "min-w-[640px]"}>
          <div
            role="row"
            class={`${endpointGrid(timed())} h-9 border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-950/50 dark:text-slate-400`}
          >
            <For each={visibleColumns()}>
              {(column, index) => (
                <Show
                  when={column.key}
                  fallback={
                    <span role="columnheader" title={column.title} class="text-right">
                      {column.label}
                    </span>
                  }
                >
                  {(key) => (
                    <button
                      role="columnheader"
                      type="button"
                      title={column.title}
                      onClick={() => sortNginxEndpoints(key())}
                      class={cn(
                        "flex items-center gap-1 hover:text-slate-800 dark:hover:text-slate-200",
                        index() > 0 && "justify-end",
                        filters().sortKey === key() && "text-violet-700 dark:text-violet-300",
                      )}
                    >
                      {column.label}
                      <Show when={filters().sortKey === key()}>
                        <Dynamic
                          component={filters().sortDir === "desc" ? ArrowDown : ArrowUp}
                          class="size-3"
                        />
                      </Show>
                    </button>
                  )}
                </Show>
              )}
            </For>
          </div>
          <Show when={props.result.endpoints.length > 0}>
            <VirtualList
              items={props.result.endpoints}
              rowHeight={ROW_HEIGHT}
              overscan={8}
              height={Math.min(ROW_HEIGHT * 14, props.result.endpoints.length * ROW_HEIGHT)}
            >
              {(row) => (
                <EndpointRow
                  row={row()}
                  metric={props.metric}
                  timed={timed()}
                  maxCount={maxCount()}
                />
              )}
            </VirtualList>
          </Show>
        </div>
      </div>
      <Show when={props.result.endpoints.length === 0}>
        <p class="px-3 py-8 text-center text-xs text-slate-500">
          No endpoints match these filters.
        </p>
      </Show>
    </section>
  );
}
