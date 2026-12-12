import { createMemo, For, Show } from "solid-js";
import { Dynamic } from "@solidjs/web";
import ArrowDown from "@lucide/solid/icons/arrow-down";
import ArrowUp from "@lucide/solid/icons/arrow-up";
import ArrowUpDown from "@lucide/solid/icons/arrow-up-down";
import ExternalLink from "@lucide/solid/icons/external-link";
import Flame from "@lucide/solid/icons/flame";
import Info from "@lucide/solid/icons/info";
import RotateCcw from "@lucide/solid/icons/rotate-ccw";
import {
  countActiveMongoFilters,
  type MongoSlowQuery,
  type MongoSlowQuerySortField,
} from "../../mongo/types";
import { mongoState, mongoStore } from "../../store/mongoStore";
import { resetMongoFilters } from "../../hooks/useMongoParserWorker";
import { formatMs, formatNum, formatRatio } from "../../utils/format";
import { cn } from "../../utils/cn";
import { VirtualList } from "../ui/VirtualList";

const { setActiveSlowQuery, setSlowSort } = mongoStore.getState();

const GRID =
  "grid grid-cols-[100px_85px_110px_1fr_80px_80px_80px_70px_110px_36px] items-center gap-x-2 px-4";
const ROW_HEIGHT = 44;
const NO_QUERIES: MongoSlowQuery[] = [];

function getDurationClass(ms: number) {
  if (ms >= 5000)
    return "border-rose-600 bg-rose-600 text-white dark:border-rose-500 dark:bg-rose-500";
  if (ms >= 1000)
    return "border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-300";
  if (ms >= 500)
    return "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-300";
  return "border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200";
}

function compare(a: MongoSlowQuery, b: MongoSlowQuery, field: MongoSlowQuerySortField): number {
  switch (field) {
    case "timestamp":
      return a.epochMs - b.epochMs;
    case "docsExamined":
      return a.docsExamined - b.docsExamined;
    case "keysExamined":
      return a.keysExamined - b.keysExamined;
    case "nreturned":
      return a.nreturned - b.nreturned;
    case "scanRatio":
      return a.scanRatio - b.scanRatio;
    case "collection":
      return a.collection.localeCompare(b.collection);
    default:
      return a.durationMs - b.durationMs;
  }
}

function SlowQueryRow(props: { q: MongoSlowQuery }) {
  const q = () => props.q;
  return (
    <div
      onClick={() => setActiveSlowQuery(q())}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          setActiveSlowQuery(q());
        }
      }}
      role="button"
      tabindex={0}
      aria-label={`Inspect slow query on ${q().ns}, duration ${q().durationMs}ms`}
      class={cn(
        GRID,
        "h-full cursor-pointer border-b border-slate-100 text-[13px] hover:bg-emerald-50/40 dark:border-slate-800/70 dark:hover:bg-emerald-950/20",
      )}
    >
      <div
        class="truncate font-mono text-[11px] text-slate-500 dark:text-slate-400"
        title={q().timestamp}
      >
        {q().timestamp.length >= 19 ? q().timestamp.slice(11, 19) : q().timestamp}
      </div>
      <div>
        <span
          class={cn(
            "inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold",
            getDurationClass(q().durationMs),
          )}
        >
          {formatMs(q().durationMs)}
        </span>
      </div>
      <div class="flex min-w-0 flex-col pr-2">
        <span
          class={cn(
            "truncate text-[11px]",
            q().user && q().user !== "system"
              ? "font-semibold text-emerald-700 dark:text-emerald-300"
              : "text-slate-500 dark:text-slate-400",
          )}
          title={`User: ${q().user || "system"}${q().ctx ? ` (${q().ctx})` : ""}`}
        >
          {q().user || "system"}
        </span>
        <Show when={q().ctx}>
          <span class="truncate font-mono text-[9px] text-slate-400">{q().ctx}</span>
        </Show>
      </div>
      <div class="flex min-w-0 items-center gap-1.5 pr-3">
        <span class="truncate font-semibold text-slate-900 dark:text-slate-100" title={q().ns}>
          {q().collection}
        </span>
        <span class="shrink-0 rounded bg-slate-100 px-1 py-0.5 text-[10px] font-bold uppercase text-slate-600 dark:bg-slate-800 dark:text-slate-400">
          {q().op}
        </span>
        <Show
          when={q().isCollscan}
          fallback={
            <span
              class="max-w-[120px] shrink-0 truncate rounded bg-emerald-100 px-1 py-0.5 text-[10px] font-semibold text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300"
              title={q().planSummary}
            >
              {q().planSummary}
            </span>
          }
        >
          <span class="flex shrink-0 items-center gap-0.5 rounded bg-amber-100 px-1 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-950/80 dark:text-amber-300">
            <Flame class="size-3" />
            COLLSCAN
          </span>
        </Show>
      </div>
      <div class="text-right font-mono text-slate-700 dark:text-slate-300">
        {formatNum(q().docsExamined)}
      </div>
      <div class="text-right font-mono text-slate-600 dark:text-slate-400">
        {formatNum(q().keysExamined)}
      </div>
      <div class="text-right font-mono text-slate-600 dark:text-slate-400">
        {formatNum(q().nreturned)}
      </div>
      <div class="text-right font-mono">
        <span
          class={cn(
            q().scanRatio >= 1000
              ? "font-bold text-rose-600 dark:text-rose-400"
              : q().scanRatio >= 100
                ? "font-semibold text-amber-600 dark:text-amber-400"
                : "text-slate-600 dark:text-slate-400",
          )}
        >
          {formatRatio(q().scanRatio)}
        </span>
      </div>
      <div
        class="truncate pl-2 font-mono text-[11px] text-slate-500 dark:text-slate-400"
        title={q().remote}
      >
        {q().remote || "unknown"}
      </div>
      <div class="flex justify-center text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400">
        <ExternalLink class="size-3.5" />
      </div>
    </div>
  );
}

const HEADERS: { field: MongoSlowQuerySortField | null; label: string; right?: boolean }[] = [
  { field: "timestamp", label: "Time" },
  { field: "durationMs", label: "Duration" },
  { field: null, label: "User" },
  { field: "collection", label: "Collection & plan" },
  { field: "docsExamined", label: "Docs scanned", right: true },
  { field: "keysExamined", label: "Keys scanned", right: true },
  { field: "nreturned", label: "Returned", right: true },
  { field: "scanRatio", label: "Ratio", right: true },
];

function SortIcon(props: { field: MongoSlowQuerySortField }) {
  const active = () => mongoState.filters.slowSortField === props.field;
  return (
    <Dynamic
      component={
        active()
          ? mongoState.filters.slowSortDirection === "asc"
            ? ArrowUp
            : ArrowDown
          : ArrowUpDown
      }
      class={cn(
        "size-3",
        active() ? "text-emerald-600 dark:text-emerald-400" : "text-slate-400 opacity-60",
      )}
    />
  );
}

export function MongoSlowQueryTable() {
  const activeFilterCount = () => countActiveMongoFilters(mongoState.filters);
  const totalSlow = () => mongoState.result?.summary.slowQueryCount ?? 0;

  const sortedQueries = createMemo(() => {
    const queries = mongoState.result?.slowQueries ?? NO_QUERIES;
    const field = mongoState.filters.slowSortField;
    const asc = mongoState.filters.slowSortDirection === "asc";
    return [...queries].sort((a, b) => (asc ? compare(a, b, field) : -compare(a, b, field)));
  });

  return (
    <Show
      when={sortedQueries().length > 0}
      fallback={
        <div class="flex h-64 flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center dark:border-slate-700 dark:bg-slate-900">
          <Info class="size-8 text-slate-400" />
          <p class="mt-2 text-sm font-semibold text-slate-700 dark:text-slate-300">
            No slow query occurrences match filters
          </p>
          <Show when={activeFilterCount() > 0}>
            <button
              type="button"
              data-testid="mongo-slow-empty-reset"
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
          <h2 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Slow queries</h2>
          <span class="text-xs text-slate-500 tabular-nums dark:text-slate-400">
            {totalSlow() > sortedQueries().length
              ? `slowest ${formatNum(sortedQueries().length)} of ${formatNum(totalSlow())}`
              : formatNum(sortedQueries().length)}
          </span>
          <span class="text-xs text-slate-500 dark:text-slate-400">
            · select a row for the full command and plan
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
                  <Show
                    when={h.field}
                    fallback={
                      <div class="flex items-center gap-1 text-slate-600 dark:text-slate-400">
                        <span>{h.label}</span>
                      </div>
                    }
                  >
                    {(field) => (
                      <button
                        type="button"
                        onClick={() => setSlowSort(field())}
                        class={cn(
                          "flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-200",
                          h.right && "justify-end",
                        )}
                      >
                        <span>{h.label}</span>
                        <SortIcon field={field()} />
                      </button>
                    )}
                  </Show>
                )}
              </For>
              <div class="pl-2">Client</div>
              <div />
            </div>
            <VirtualList
              items={sortedQueries()}
              rowHeight={ROW_HEIGHT}
              height={Math.min(620, Math.max(280, sortedQueries().length * ROW_HEIGHT))}
            >
              {(q) => <SlowQueryRow q={q()} />}
            </VirtualList>
          </div>
        </div>
      </section>
    </Show>
  );
}
