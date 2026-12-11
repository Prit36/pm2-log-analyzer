import { RotateCcw, Search, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useMongoStore, type MongoActiveView } from "../../store/mongoStore";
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
} = useMongoStore.getState();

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
  const {
    activeView,
    filters,
    operations,
    collections,
    userNames,
    userCount,
    patternCount,
    slowQueryCount,
    collscanCount,
    totalErrors,
  } = useMongoStore(
    useShallow((s) => ({
      activeView: s.activeView,
      filters: s.filters,
      operations: s.result?.operations ?? [],
      collections: s.result?.collections ?? [],
      userNames: s.result?.userNames ?? [],
      userCount: s.result?.users.length ?? 0,
      patternCount: s.result?.patterns.length ?? 0,
      slowQueryCount: s.result?.summary.slowQueryCount ?? 0,
      collscanCount: s.result?.summary.collscanCount ?? 0,
      totalErrors: s.result?.errors.reduce((sum, e) => sum + e.count, 0) ?? 0,
    })),
  );

  const activeFilterCount = countActiveMongoFilters(filters);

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
    patterns: patternCount,
    slow_queries: slowQueryCount,
    users: userCount > 0 ? userCount : null,
    charts: null,
    diagnostics: totalErrors > 0 ? totalErrors : null,
  } satisfies Record<MongoActiveView, number | null>;

  return (
    <div className="z-20 -mx-4 border-b border-slate-200 bg-slate-50/90 px-4 backdrop-blur md:sticky md:top-0 lg:-mx-8 lg:px-8 dark:border-slate-800 dark:bg-slate-950/85">
      <nav
        aria-label="MongoDB analysis views"
        className="-mx-1 flex gap-1 overflow-x-auto border-b border-slate-200 [scrollbar-width:none] lg:hidden dark:border-slate-800"
      >
        {VIEW_TABS.map((tab) => {
          const active = activeView === tab.id;
          const count = tabCounts[tab.id];
          return (
            <button
              key={tab.id}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => setActiveView(tab.id)}
              className={cn(
                "flex shrink-0 items-center gap-1.5 px-2.5 py-2.5 text-[13px] font-medium",
                active
                  ? MODE_THEME.mongo.tabActive
                  : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200",
              )}
            >
              {tab.label}
              {count != null && (
                <span className="text-xs text-slate-400 tabular-nums">{formatNum(count)}</span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="flex flex-wrap items-center gap-2 py-2.5">
        <label className="relative min-w-52 flex-1">
          <span className="sr-only">Search collection, plan or IP</span>
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-slate-400"
            aria-hidden
          />
          <input
            type="text"
            value={filters.searchQuery}
            onChange={(e) => handleSearchChange(e.target.value)}
            placeholder="Search collection, plan, client IP"
            className={cn(inputClass, ring, "w-full pr-8 pl-8")}
          />
          {filters.searchQuery && (
            <button
              type="button"
              onClick={() => handleSearchChange("")}
              className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              aria-label="Clear search"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          )}
        </label>
        <Segmented
          label="Query plan"
          value={filters.planFilter}
          onChange={handlePlanChange}
          activeClass={MODE_THEME.mongo.segActive}
          options={[
            { value: "all", label: "All plans", testId: "mongo-filter-plan-all" },
            {
              value: "collscan_only",
              label: `COLLSCAN ${formatNum(collscanCount)}`,
              testId: "mongo-filter-plan-collscan",
            },
            { value: "ixscan_only", label: "IXSCAN", testId: "mongo-filter-plan-ixscan" },
          ]}
        />
        <Segmented
          label="Minimum duration"
          value={String(filters.minDurationMs)}
          onChange={(v) => handleMinDuration(Number(v))}
          activeClass={MODE_THEME.mongo.segActive}
          options={DURATION_PRESETS.map((preset) => ({
            value: String(preset.ms),
            label: preset.label,
            testId: `mongo-filter-duration-${preset.ms}`,
          }))}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2 pb-2.5">
        <select
          aria-label="Operation"
          value={filters.operation}
          onChange={(e) => handleOpChange(e.target.value)}
          className={selectClass}
        >
          <option value="all">All operations</option>
          {operations.map((op) => (
            <option key={op} value={op}>
              {op}
            </option>
          ))}
        </select>
        {collections.length > 0 && (
          <select
            aria-label="Collection"
            value={filters.collection}
            onChange={(e) => handleCollectionChange(e.target.value)}
            className={selectClass}
          >
            <option value="all">All {collections.length} collections</option>
            {collections.map((c) => (
              <option key={c.ns} value={c.ns}>
                {c.collection} ({formatNum(c.queryCount)})
              </option>
            ))}
          </select>
        )}
        {userNames.length > 0 && (
          <select
            aria-label="User"
            value={filters.userFilter}
            onChange={(e) => handleUserChange(e.target.value)}
            className={selectClass}
          >
            <option value="all">All {userNames.length} users</option>
            {userNames.map((u) => (
              <option key={u} value={u}>
                {u}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          aria-pressed={filters.highScanRatioOnly}
          onClick={handleScanRatioToggle}
          className={cn(
            "h-8 rounded-md border px-2.5 text-[13px] font-medium",
            filters.highScanRatioOnly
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
          disabled={activeFilterCount === 0}
          className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium text-slate-600 hover:bg-slate-200/70 disabled:pointer-events-none disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800"
          title="Reset all filters"
        >
          <RotateCcw className="size-3.5" aria-hidden />
          Reset
          {activeFilterCount > 0 && (
            <span className="rounded-full bg-slate-900 px-1.5 text-[10px] font-bold text-white dark:bg-white dark:text-slate-900">
              {activeFilterCount}
            </span>
          )}
        </button>
      </div>
    </div>
  );
}
