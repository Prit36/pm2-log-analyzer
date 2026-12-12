import { For, Show } from "solid-js";
import RotateCcw from "@lucide/solid/icons/rotate-ccw";
import Search from "@lucide/solid/icons/search";
import X from "@lucide/solid/icons/x";
import { mongoState, mongoStore, type MongoActiveView } from "../../store/mongoStore";
import { ariaBool } from "../../utils/aria";
import { reaggregateMongo, resetMongoFilters } from "../../hooks/useMongoParserWorker";
import { countActiveMongoFilters, type MongoPlanFilter } from "../../mongo/types";
import { cn } from "../../utils/cn";
import { formatNum } from "../../utils/format";
import { MODE_THEME } from "../ui/theme";
import { inputClass, Segmented } from "../ui/primitives";

const {
  setActiveView,
  setCollectionFilter,
  setMinDurationMs,
  setOperationFilter,
  setPlanFilter,
  setSearchQuery,
  setUserFilter,
  toggleHighScanRatio,
} = mongoStore.getState();

const VIEW_TABS: { id: MongoActiveView; label: string }[] = [
  { id: "patterns", label: "Query patterns" },
  { id: "slow_queries", label: "Slow query log" },
  { id: "users", label: "Users & clients" },
  { id: "charts", label: "Latency charts" },
  { id: "diagnostics", label: "Diagnostics" },
];

const ring = MODE_THEME.mongo.ring;
const selectClass = cn(inputClass, ring, "max-w-56 pr-7");

const DURATION_PRESETS = [
  { label: "All", ms: 0 },
  { label: ">100ms", ms: 100 },
  { label: ">500ms", ms: 500 },
  { label: ">1s", ms: 1000 },
  { label: ">5s", ms: 5000 },
];

export function MongoFilterBar() {
  const filters = () => mongoState.filters;
  const result = () => mongoState.result;
  const operations = () => result()?.operations ?? [];
  const collections = () => result()?.collections ?? [];
  const userNames = () => result()?.userNames ?? [];
  const collscanCount = () => result()?.summary.collscanCount ?? 0;

  const activeFilterCount = () => countActiveMongoFilters(filters());

  const handleOpChange = (op: string) => {
    setOperationFilter(op);
    void reaggregateMongo();
  };

  const handleUserChange = (user: string) => {
    setUserFilter(user);
    void reaggregateMongo();
  };

  const handlePlanChange = (plan: MongoPlanFilter) => {
    setPlanFilter(plan);
    void reaggregateMongo();
  };

  const handleMinDuration = (ms: number) => {
    setMinDurationMs(ms);
    void reaggregateMongo();
  };

  const handleCollectionChange = (coll: string) => {
    setCollectionFilter(coll);
    void reaggregateMongo();
  };

  const handleSearchChange = (val: string) => {
    setSearchQuery(val);
    void reaggregateMongo();
  };

  const handleScanRatioToggle = () => {
    toggleHighScanRatio();
    void reaggregateMongo();
  };

  const tabCounts = {
    patterns: () => result()?.patterns.length ?? 0,
    slow_queries: () => result()?.summary.slowQueryCount ?? 0,
    users: () => result()?.users.length || null,
    charts: () => null,
    diagnostics: () => result()?.errors.reduce((sum, e) => sum + e.count, 0) || null,
  } satisfies Record<MongoActiveView, () => number | null>;

  return (
    <div class="z-20 -mx-4 border-b border-slate-200 bg-slate-50/90 px-4 backdrop-blur md:sticky md:top-0 lg:-mx-8 lg:px-8 dark:border-slate-800 dark:bg-slate-950/85">
      <nav
        aria-label="MongoDB analysis views"
        class="-mx-1 flex gap-1 overflow-x-auto border-b border-slate-200 [scrollbar-width:none] lg:hidden dark:border-slate-800"
      >
        <For each={VIEW_TABS}>
          {(tab) => {
            const active = () => mongoState.activeView === tab.id;
            const count = () => tabCounts[tab.id]();
            return (
              <button
                type="button"
                aria-current={active() ? "page" : undefined}
                onClick={() => setActiveView(tab.id)}
                class={cn(
                  "flex shrink-0 items-center gap-1.5 px-2.5 py-2.5 text-[13px] font-medium",
                  active()
                    ? MODE_THEME.mongo.tabActive
                    : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200",
                )}
              >
                {tab.label}
                <Show when={count() != null}>
                  <span class="text-xs text-slate-400 tabular-nums">{formatNum(count() ?? 0)}</span>
                </Show>
              </button>
            );
          }}
        </For>
      </nav>

      <div class="flex flex-wrap items-center gap-2 py-2.5">
        <label class="relative min-w-52 flex-1">
          <span class="sr-only">Search collection, plan or IP</span>
          <Search
            class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-slate-400"
            aria-hidden="true"
          />
          <input
            type="text"
            value={filters().searchQuery}
            onInput={(e) => handleSearchChange(e.currentTarget.value)}
            placeholder="Search collection, plan, client IP"
            class={cn(inputClass, ring, "w-full pr-8 pl-8")}
          />
          <Show when={filters().searchQuery}>
            <button
              type="button"
              onClick={() => handleSearchChange("")}
              class="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              aria-label="Clear search"
            >
              <X class="size-3.5" aria-hidden="true" />
            </button>
          </Show>
        </label>
        <Segmented
          label="Query plan"
          value={filters().planFilter}
          onChange={handlePlanChange}
          activeClass={MODE_THEME.mongo.segActive}
          options={[
            { value: "all", label: "All plans", testId: "mongo-filter-plan-all" },
            {
              value: "collscan_only",
              label: `COLLSCAN ${formatNum(collscanCount())}`,
              testId: "mongo-filter-plan-collscan",
            },
            { value: "ixscan_only", label: "IXSCAN", testId: "mongo-filter-plan-ixscan" },
          ]}
        />
        <Segmented
          label="Minimum duration"
          value={String(filters().minDurationMs)}
          onChange={(v) => handleMinDuration(Number(v))}
          activeClass={MODE_THEME.mongo.segActive}
          options={DURATION_PRESETS.map((preset) => ({
            value: String(preset.ms),
            label: preset.label,
            testId: `mongo-filter-duration-${preset.ms}`,
          }))}
        />
      </div>

      <div class="flex flex-wrap items-center gap-2 pb-2.5">
        <select
          aria-label="Operation"
          value={filters().operation}
          onChange={(e) => handleOpChange(e.currentTarget.value)}
          class={selectClass}
        >
          <option value="all">All operations</option>
          <For each={operations()}>{(op) => <option value={op}>{op}</option>}</For>
        </select>
        <Show when={collections().length > 0}>
          <select
            aria-label="Collection"
            value={filters().collection}
            onChange={(e) => handleCollectionChange(e.currentTarget.value)}
            class={selectClass}
          >
            <option value="all">All {collections().length} collections</option>
            <For each={collections()}>
              {(c) => (
                <option value={c.ns}>
                  {c.collection} ({formatNum(c.queryCount)})
                </option>
              )}
            </For>
          </select>
        </Show>
        <Show when={userNames().length > 0}>
          <select
            aria-label="User"
            value={filters().userFilter}
            onChange={(e) => handleUserChange(e.currentTarget.value)}
            class={selectClass}
          >
            <option value="all">All {userNames().length} users</option>
            <For each={userNames()}>{(u) => <option value={u}>{u}</option>}</For>
          </select>
        </Show>
        <button
          type="button"
          aria-pressed={ariaBool(filters().highScanRatioOnly)}
          onClick={handleScanRatioToggle}
          class={cn(
            "h-8 rounded-md border px-2.5 text-[13px] font-medium",
            filters().highScanRatioOnly
              ? "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-200"
              : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800",
          )}
          title="Only queries that examined more than 100 documents per document returned"
        >
          Scanned &gt; 100× returned
        </button>
        <button
          type="button"
          data-testid="mongo-reset-filters"
          onClick={() => void resetMongoFilters()}
          disabled={activeFilterCount() === 0}
          class="ml-auto inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium text-slate-600 hover:bg-slate-200/70 disabled:pointer-events-none disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800"
          title="Reset all filters"
        >
          <RotateCcw class="size-3.5" aria-hidden="true" />
          Reset
          <Show when={activeFilterCount() > 0}>
            <span class="rounded-full bg-slate-900 px-1.5 text-[10px] font-bold text-white dark:bg-white dark:text-slate-900">
              {activeFilterCount()}
            </span>
          </Show>
        </button>
      </div>
    </div>
  );
}
