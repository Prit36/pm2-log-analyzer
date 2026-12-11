import { RotateCcw, Search, SlidersHorizontal, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import {
  countActiveAnalysisFilters,
  EMPTY_DATES,
  EMPTY_METHODS,
  useAnalysisStore,
} from "../store/analysisStore";
import { reaggregate, resetPm2Filters } from "../hooks/useParserWorker";
import type { NormalizeMode, StatusFamily } from "../parser";
import { formatDate, formatNum } from "../utils/format";
import { cn } from "../utils/cn";
import { MODE_THEME } from "./ui/theme";
import { Field, inputClass, labelClass, Menu } from "./ui/primitives";

const ring = MODE_THEME.pm2.ring;
const selectClass = cn(inputClass, ring, "pr-7");

function isNormalizeMode(value: string): value is NormalizeMode {
  return value === "collapseIds" || value === "stripQuery" || value === "exact";
}

function isStatusFamily(value: string): value is StatusFamily {
  return (
    value === "all" || value === "2xx" || value === "3xx" || value === "4xx" || value === "5xx"
  );
}

const { setFilters, setMethodFilter, toggleMethod } = useAnalysisStore.getState();

window.addEventListener("keydown", (e: KeyboardEvent) => {
  if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target;
  if (
    t instanceof HTMLElement &&
    (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)
  )
    return;
  const input = document.querySelector<HTMLInputElement>("input[data-filter-search]");
  if (input) {
    e.preventDefault();
    input.focus();
  }
});

function applyAndReaggregate(patch: Parameters<typeof setFilters>[0]) {
  setFilters(patch);
  void reaggregate();
}

function MethodChips({ methods, selected }: { methods: string[]; selected: string[] }) {
  if (methods.length === 0) return null;
  const all = selected.length === 0;
  return (
    <div role="group" aria-label="HTTP methods" className="flex flex-wrap items-center gap-1">
      {methods.map((m) => {
        const on = !all && selected.includes(m);
        return (
          <button
            key={m}
            type="button"
            aria-pressed={on}
            onClick={() =>
              on && selected.length === 1
                ? setMethodFilter([])
                : all
                  ? setMethodFilter([m])
                  : toggleMethod(m)
            }
            className={cn(
              "h-6 rounded-md px-2 font-mono-data text-[11px] font-semibold tracking-wide transition-colors",
              on
                ? "bg-blue-600 text-white dark:bg-blue-500"
                : "bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700",
            )}
          >
            {m}
          </button>
        );
      })}
    </div>
  );
}

/** Sticky filter bar for the PM2 endpoint table and charts. */
export function FilterBar({
  matchedRequests,
  matchedEndpoints,
  totalRequests,
}: {
  matchedRequests: number;
  matchedEndpoints: number;
  totalRequests: number;
}) {
  const { filters, methods, dates } = useAnalysisStore(
    useShallow((s) => ({
      filters: s.filters,
      methods: s.result?.methods ?? EMPTY_METHODS,
      dates: s.result?.dates ?? EMPTY_DATES,
    })),
  );
  const active = countActiveAnalysisFilters(filters);
  const narrowed =
    filters.query.trim() !== "" ||
    filters.statusFamily !== "all" ||
    filters.minMs > 0 ||
    filters.methods.length > 0;
  const share = totalRequests > 0 ? (matchedRequests / totalRequests) * 100 : 0;
  const advanced =
    (filters.normalizeMode !== "collapseIds" ? 1 : 0) + (filters.topN !== 50 ? 1 : 0);

  return (
    <div className="z-20 -mx-4 border-b md:sticky md:top-0 border-slate-200 bg-slate-50/90 px-4 py-2.5 backdrop-blur lg:-mx-8 lg:px-8 dark:border-slate-800 dark:bg-slate-950/85">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-52 flex-1">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-slate-400"
            aria-hidden
          />
          <input
            data-filter-search
            type="search"
            aria-label="Filter endpoints"
            value={filters.query}
            onChange={(e) => setFilters({ query: e.target.value })}
            placeholder="Filter endpoints"
            className={cn(inputClass, ring, "w-full pr-8 pl-8")}
          />
          {filters.query ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setFilters({ query: "" })}
              className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          ) : (
            <kbd className="pointer-events-none absolute top-1/2 right-2 hidden -translate-y-1/2 rounded border border-slate-200 px-1.5 font-mono-data text-[10px] text-slate-400 sm:block dark:border-slate-700">
              /
            </kbd>
          )}
        </div>

        <select
          data-testid="filter-status"
          aria-label="Status codes"
          value={filters.statusFamily}
          onChange={(e) => {
            if (isStatusFamily(e.target.value))
              applyAndReaggregate({ statusFamily: e.target.value });
          }}
          className={selectClass}
        >
          <option value="all">All statuses</option>
          <option value="2xx">2xx success</option>
          <option value="3xx">3xx redirect</option>
          <option value="4xx">4xx client error</option>
          <option value="5xx">5xx server error</option>
        </select>

        {dates.length > 1 && (
          <select
            data-testid="filter-date"
            aria-label="Day"
            value={filters.dateFilter}
            onChange={(e) => applyAndReaggregate({ dateFilter: e.target.value })}
            className={selectClass}
          >
            <option value="all">All {dates.length} days</option>
            {dates.map((d) => (
              <option key={d} value={d}>
                {formatDate(d)}
              </option>
            ))}
          </select>
        )}

        <label className="flex items-center">
          <span className="sr-only">Minimum latency in milliseconds</span>
          <span className="flex h-8 items-center rounded-l-md border border-r-0 border-slate-200 bg-slate-100 px-2 text-xs text-slate-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400">
            ≥
          </span>
          <input
            data-testid="filter-min-ms"
            type="number"
            min={0}
            step={50}
            value={filters.minMs || ""}
            placeholder="0"
            onChange={(e) =>
              applyAndReaggregate({ minMs: Math.max(0, Number(e.target.value) || 0) })
            }
            className={cn(inputClass, ring, "w-20 rounded-none border-r-0 tabular-nums")}
          />
          <span className="flex h-8 items-center rounded-r-md border border-slate-200 bg-slate-100 px-2 text-xs text-slate-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400">
            ms
          </span>
        </label>

        <div className="ml-auto flex items-center gap-1.5">
          <Menu
            label={
              <>
                <SlidersHorizontal className="size-3.5" aria-hidden />
                Options
                {advanced > 0 && (
                  <span className="rounded-full bg-blue-100 px-1.5 text-[10px] font-bold text-blue-700 dark:bg-blue-950 dark:text-blue-300">
                    {advanced}
                  </span>
                )}
              </>
            }
          >
            <div className="flex w-60 flex-col gap-3 p-2">
              <Field label="Group paths">
                <select
                  value={filters.normalizeMode}
                  onChange={(e) => {
                    if (isNormalizeMode(e.target.value))
                      applyAndReaggregate({ normalizeMode: e.target.value });
                  }}
                  className={selectClass}
                >
                  <option value="collapseIds">Collapse IDs (/users/:id)</option>
                  <option value="stripQuery">Strip query strings</option>
                  <option value="exact">Exact paths</option>
                </select>
              </Field>
              <Field label="Rows shown">
                <input
                  type="number"
                  min={1}
                  max={500}
                  value={filters.topN}
                  onChange={(e) =>
                    setFilters({ topN: Math.min(500, Math.max(1, Number(e.target.value) || 1)) })
                  }
                  className={cn(inputClass, ring, "w-full tabular-nums")}
                />
              </Field>
              <p className={cn(labelClass, "normal-case tracking-normal font-normal")}>
                Sort by clicking a column header.
              </p>
            </div>
          </Menu>
          <button
            type="button"
            data-testid="pm2-reset-filters"
            disabled={active === 0}
            onClick={() => void resetPm2Filters()}
            title="Reset all filters"
            className="inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium text-slate-600 hover:bg-slate-200/70 disabled:pointer-events-none disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <RotateCcw className="size-3.5" aria-hidden />
            Reset
            {active > 0 && (
              <span className="rounded-full bg-slate-900 px-1.5 text-[10px] font-bold text-white dark:bg-white dark:text-slate-900">
                {active}
              </span>
            )}
          </button>
        </div>
      </div>
      {(methods.length > 0 || narrowed) && (
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
          {methods.length > 0 && (
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-500 dark:text-slate-400">Methods</span>
              <MethodChips methods={methods} selected={filters.methods} />
              {filters.methods.length > 0 && (
                <button
                  type="button"
                  onClick={() => setMethodFilter([])}
                  className="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
                >
                  Show all
                </button>
              )}
            </div>
          )}
          {narrowed && (
            <p className="ml-auto text-xs text-slate-500 dark:text-slate-400" role="status">
              Showing{" "}
              <span className="font-semibold text-slate-800 tabular-nums dark:text-slate-100">
                {formatNum(matchedRequests)}
              </span>{" "}
              of {formatNum(totalRequests)} requests (
              {share > 0 && share < 0.1 ? "<0.1" : share.toFixed(share >= 10 ? 0 : 1)}%) in{" "}
              {formatNum(matchedEndpoints)} endpoints · summary cards are not filtered
            </p>
          )}
        </div>
      )}
    </div>
  );
}
