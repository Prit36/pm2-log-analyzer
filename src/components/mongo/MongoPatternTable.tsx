import { createMemo, createSignal, For, Show } from "solid-js";
import { Dynamic } from "@solidjs/web";
import ArrowDown from "@lucide/solid/icons/arrow-down";
import ArrowUp from "@lucide/solid/icons/arrow-up";
import ArrowUpDown from "@lucide/solid/icons/arrow-up-down";
import Check from "@lucide/solid/icons/check";
import Copy from "@lucide/solid/icons/copy";
import ExternalLink from "@lucide/solid/icons/external-link";
import Flame from "@lucide/solid/icons/flame";
import Lightbulb from "@lucide/solid/icons/lightbulb";
import RotateCcw from "@lucide/solid/icons/rotate-ccw";
import {
  countActiveMongoFilters,
  type MongoQueryPattern,
  type MongoSortField,
} from "../../mongo/types";
import { mongoState, mongoStore } from "../../store/mongoStore";
import { resetMongoFilters } from "../../hooks/useMongoParserWorker";
import { formatDuration, formatMs, formatNum, formatRatio } from "../../utils/format";
import { cn } from "../../utils/cn";
import { VirtualList } from "../ui/VirtualList";

const { setActiveSlowQuery, setSort, showToast } = mongoStore.getState();

const GRID =
  "grid grid-cols-[minmax(0,2.2fr)_80px_90px_70px_75px_75px_85px_1.6fr_40px] items-center gap-x-2 px-4";
const ROW_HEIGHT = 56;
const NO_PATTERNS: MongoQueryPattern[] = [];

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

function inspect(p: MongoQueryPattern) {
  const { userFilter } = mongoStore.getState().filters;
  setActiveSlowQuery(
    userFilter !== "all" && !p.exampleQuery.user
      ? { ...p.exampleQuery, user: userFilter }
      : p.exampleQuery,
  );
}

function compare(a: MongoQueryPattern, b: MongoQueryPattern, field: MongoSortField): number {
  switch (field) {
    case "count":
      return a.count - b.count;
    case "avgDurationMs":
      return a.avgDurationMs - b.avgDurationMs;
    case "p95DurationMs":
      return a.p95DurationMs - b.p95DurationMs;
    case "maxDurationMs":
      return a.maxDurationMs - b.maxDurationMs;
    case "scanRatio":
      return a.scanRatio - b.scanRatio;
    case "collection":
      return a.collection.localeCompare(b.collection);
    default:
      return a.totalDurationMs - b.totalDurationMs;
  }
}

function PatternRow(props: {
  p: MongoQueryPattern;
  copied: boolean;
  onCopied: (id: string | null) => void;
}) {
  const p = () => props.p;
  const copyIndex = (e: MouseEvent) => {
    e.stopPropagation();
    const index = p().indexSuggestion;
    if (!index) return;
    void navigator.clipboard.writeText(index);
    const id = p().id;
    props.onCopied(id);
    showToast(`Copied index: ${index}`);
    setTimeout(() => props.onCopied(null), 2000);
  };

  return (
    <div
      onClick={() => inspect(p())}
      class={cn(
        GRID,
        "h-full cursor-pointer border-b border-slate-100 text-[13px] transition-colors hover:bg-emerald-50/40 dark:border-slate-800/70 dark:hover:bg-emerald-950/20",
      )}
    >
      <div class="flex min-w-0 flex-col gap-0.5 pr-2">
        <div class="flex items-center gap-1.5">
          <span
            class={cn(
              "inline-block shrink-0 rounded px-1.5 py-0.5 font-mono-data text-[10.5px] font-semibold",
              getOpBadge(p().op),
            )}
          >
            {p().op}
          </span>
          <span class="truncate font-semibold text-slate-900 dark:text-slate-100" title={p().ns}>
            {p().collection}
          </span>
          <Show when={p().isCollscan}>
            <span class="inline-flex items-center gap-0.5 rounded bg-amber-100 px-1 py-0.2 text-[10px] font-bold text-amber-800 dark:bg-amber-950/80 dark:text-amber-300">
              <Flame class="size-2.5" />
              COLLSCAN
            </span>
          </Show>
        </div>
        <p
          class="truncate font-mono-data text-[11.5px] text-slate-500 dark:text-slate-400"
          title={p().fingerprint}
        >
          {p().fingerprint}
        </p>
      </div>
      <div class="text-right font-medium tabular-nums text-slate-700 dark:text-slate-300">
        {formatNum(p().count)}
      </div>
      <div class="text-right font-bold tabular-nums text-slate-900 dark:text-slate-100">
        {formatDuration(p().totalDurationMs)}
      </div>
      <div class="text-right tabular-nums text-slate-600 dark:text-slate-400">
        {formatMs(p().avgDurationMs)}
      </div>
      <div class="text-right font-semibold tabular-nums text-slate-900 dark:text-white">
        {formatMs(p().p95DurationMs)}
      </div>
      <div class="text-right tabular-nums text-slate-600 dark:text-slate-400">
        {formatMs(p().maxDurationMs)}
      </div>
      <div
        class={cn(
          "text-right font-medium tabular-nums",
          p().scanRatio > 100
            ? "text-rose-600 dark:text-rose-400"
            : "text-slate-600 dark:text-slate-400",
        )}
        title={`Examined avg ${formatNum(p().avgDocsExamined)} docs to return ${p().avgReturned}`}
      >
        {formatRatio(p().scanRatio)}
      </div>
      <div class="min-w-0 px-2">
        <Show
          when={p().indexSuggestion}
          fallback={<span class="text-xs text-slate-400 dark:text-slate-500">uses an index</span>}
        >
          <button
            type="button"
            onClick={copyIndex}
            title={`Click to copy: ${p().indexSuggestion}`}
            class="group flex w-full items-center justify-between gap-2 rounded-md bg-slate-900 px-2 py-1 text-left font-mono-data text-[11px] text-emerald-300 hover:bg-slate-800 dark:bg-slate-950"
          >
            <span class="flex-1 truncate">{p().indexSuggestion}</span>
            <Show
              when={props.copied}
              fallback={<Copy class="size-3 shrink-0 text-slate-400 group-hover:text-white" />}
            >
              <Check class="size-3 shrink-0 text-emerald-400" />
            </Show>
          </button>
        </Show>
      </div>
      <div class="flex justify-center text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400">
        <ExternalLink class="size-3.5" />
      </div>
    </div>
  );
}

const HEADERS: { field: MongoSortField; label: string }[] = [
  { field: "collection", label: "Collection / query shape" },
  { field: "count", label: "Count" },
  { field: "totalDurationMs", label: "Total time" },
  { field: "avgDurationMs", label: "Avg" },
  { field: "p95DurationMs", label: "p95" },
  { field: "maxDurationMs", label: "Max" },
  { field: "scanRatio", label: "Scanned ÷ returned" },
];

function SortIcon(props: { field: MongoSortField }) {
  const active = () => mongoState.filters.sortField === props.field;
  return (
    <Dynamic
      component={
        active() ? (mongoState.filters.sortDirection === "asc" ? ArrowUp : ArrowDown) : ArrowUpDown
      }
      class={cn(
        "size-3",
        active() ? "text-slate-900 dark:text-white" : "text-slate-400 opacity-60",
      )}
    />
  );
}

export function MongoPatternTable() {
  const [copiedId, setCopiedId] = createSignal<string | null>(null);
  const activeFilterCount = () => countActiveMongoFilters(mongoState.filters);

  const sortedPatterns = createMemo(() => {
    const patterns = mongoState.result?.patterns ?? NO_PATTERNS;
    const field = mongoState.filters.sortField;
    const asc = mongoState.filters.sortDirection === "asc";
    return [...patterns].sort((a, b) => (asc ? compare(a, b, field) : -compare(a, b, field)));
  });

  return (
    <Show
      when={sortedPatterns().length > 0}
      fallback={
        <div class="flex h-64 flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center dark:border-slate-700 dark:bg-slate-900">
          <Lightbulb class="size-8 text-slate-400" />
          <p class="mt-2 text-sm font-semibold text-slate-700 dark:text-slate-300">
            No query patterns found
          </p>
          <p class="text-xs text-slate-500 dark:text-slate-400">
            Try adjusting the search query, duration, or plan filters.
          </p>
          <Show when={activeFilterCount() > 0}>
            <button
              type="button"
              data-testid="mongo-pattern-empty-reset"
              onClick={() => void resetMongoFilters()}
              class="mt-3 flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-900/60"
            >
              <RotateCcw class="size-3.5" />
              <span>Reset all filters ({activeFilterCount()})</span>
            </button>
          </Show>
        </div>
      }
    >
      <section class="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <header class="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
          <h2 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Query shapes</h2>
          <span class="text-xs text-slate-500 tabular-nums dark:text-slate-400">
            {formatNum(sortedPatterns().length)}
          </span>
          <span class="text-xs text-slate-500 dark:text-slate-400">
            · select a row to see an example query
          </span>
        </header>
        <div class="overflow-x-auto">
          <div class="min-w-[1040px]">
            <div
              class={cn(
                GRID,
                "h-9 border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-950/50 dark:text-slate-400",
              )}
            >
              <For each={HEADERS}>
                {(h) => (
                  <button
                    type="button"
                    onClick={() => setSort(h.field)}
                    class={cn(
                      "flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-200",
                      h.field === "collection" ? "text-left" : "justify-end text-right",
                    )}
                  >
                    <span>{h.label}</span>
                    <SortIcon field={h.field} />
                  </button>
                )}
              </For>
              <div>Suggested index</div>
              <div />
            </div>
            <VirtualList
              items={sortedPatterns()}
              rowHeight={ROW_HEIGHT}
              height={Math.min(620, Math.max(280, sortedPatterns().length * ROW_HEIGHT))}
            >
              {(p) => <PatternRow p={p()} copied={copiedId() === p().id} onCopied={setCopiedId} />}
            </VirtualList>
          </div>
        </div>
      </section>
    </Show>
  );
}
