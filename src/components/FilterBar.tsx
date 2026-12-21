import { For, Show } from "solid-js";
import RotateCcw from "@lucide/solid/icons/rotate-ccw";
import SlidersHorizontal from "@lucide/solid/icons/sliders-horizontal";
import {
  countActiveAnalysisFilters,
  EMPTY_DATES,
  EMPTY_METHODS,
  analysisState,
  analysisStore,
} from "../store/analysisStore";
import { reaggregate, resetPm2Filters } from "../hooks/useParserWorker";
import type { NormalizeMode, StatusFamily } from "../parser";
import { decimal, formatDate, formatNum } from "../utils/format";
import { ariaBool } from "../utils/aria";
import { cn } from "../utils/cn";
import { MODE_THEME } from "./ui/theme";
import {
  Field,
  ghostButtonClass,
  inputClass,
  Menu,
  MinMsField,
  SearchInput,
} from "./ui/primitives";
import { filteredApi } from "./ApiTable";

const ring = MODE_THEME.pm2.ring;
const selectClass = cn(inputClass, ring);

function isNormalizeMode(value: string): value is NormalizeMode {
  return value === "collapseIds" || value === "stripQuery" || value === "exact";
}

function isStatusFamily(value: string): value is StatusFamily {
  return (
    value === "all" || value === "2xx" || value === "3xx" || value === "4xx" || value === "5xx"
  );
}

const { setFilters, setMethodFilter, toggleMethod } = analysisStore.getState();

window.addEventListener("keydown", (e: KeyboardEvent) => {
  if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target;
  if (
    t instanceof HTMLElement &&
    (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)
  )
    return;
  const input = document.querySelector<HTMLInputElement>("input[data-filter-search]");
  // The PM2 view stays mounted (hidden) while another mode is shown.
  if (input && input.offsetParent !== null) {
    e.preventDefault();
    input.focus();
  }
});

function applyAndReaggregate(patch: Parameters<typeof setFilters>[0]) {
  setFilters(patch);
  void reaggregate();
}

function MethodChips(props: { methods: string[] }) {
  const selected = () => analysisState.filters.methods;
  return (
    <div role="group" aria-label="HTTP methods" class="flex flex-wrap items-center gap-1">
      <For each={props.methods}>
        {(m) => {
          const all = () => selected().length === 0;
          const on = () => !all() && selected().includes(m);
          return (
            <button
              type="button"
              aria-pressed={ariaBool(on())}
              onClick={() =>
                on() && selected().length === 1
                  ? setMethodFilter([])
                  : all()
                    ? setMethodFilter([m])
                    : toggleMethod(m)
              }
              class={cn(
                "h-6 rounded-md px-2 font-mono-data text-[11px] font-semibold tracking-wide transition-colors",
                on()
                  ? "bg-blue-600 text-white dark:bg-blue-500"
                  : "bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700",
              )}
            >
              {m}
            </button>
          );
        }}
      </For>
    </div>
  );
}

/** Sticky filter bar for the PM2 endpoint table and charts. */
export function FilterBar() {
  const filters = () => analysisState.filters;
  const methods = () => analysisState.result?.methods ?? EMPTY_METHODS;
  const dates = () => analysisState.result?.dates ?? EMPTY_DATES;
  const totalRequests = () => analysisState.result?.summary.matched ?? 0;
  const active = () => countActiveAnalysisFilters(filters());
  const narrowed = () => {
    const f = filters();
    return f.query.trim() !== "" || f.statusFamily !== "all" || f.minMs > 0 || f.methods.length > 0;
  };
  const share = () =>
    totalRequests() > 0 ? (filteredApi().matchedRequests / totalRequests()) * 100 : 0;
  const advanced = () =>
    (filters().normalizeMode !== "collapseIds" ? 1 : 0) + (filters().topN !== 50 ? 1 : 0);

  return (
    <div class="z-20 -mx-3 border-b border-slate-200 bg-slate-50/90 px-3 py-2.5 backdrop-blur md:sticky md:top-0 lg:-mx-6 lg:px-6 dark:border-slate-800 dark:bg-slate-950/85">
      <div class="flex flex-wrap items-center gap-2">
        <SearchInput
          label="Filter endpoints"
          value={filters().query}
          onInput={(query) => setFilters({ query })}
          ring={ring}
          shortcut
          class="min-w-52 flex-1"
        />

        <select
          data-testid="filter-status"
          aria-label="Status codes"
          value={filters().statusFamily}
          onChange={(e) => {
            const value = e.currentTarget.value;
            if (isStatusFamily(value)) applyAndReaggregate({ statusFamily: value });
          }}
          class={selectClass}
        >
          <option value="all">All statuses</option>
          <option value="2xx">2xx success</option>
          <option value="3xx">3xx redirect</option>
          <option value="4xx">4xx client error</option>
          <option value="5xx">5xx server error</option>
        </select>

        <Show when={dates().length > 1}>
          <select
            data-testid="filter-date"
            aria-label="Day"
            value={filters().dateFilter}
            onChange={(e) => applyAndReaggregate({ dateFilter: e.currentTarget.value })}
            class={selectClass}
          >
            <option value="all">All {dates().length} days</option>
            <For each={dates()}>{(d) => <option value={d}>{formatDate(d)}</option>}</For>
          </select>
        </Show>

        <MinMsField
          label="Minimum latency in milliseconds"
          testId="filter-min-ms"
          value={filters().minMs}
          onChange={(minMs) => applyAndReaggregate({ minMs })}
        />

        <div class="ml-auto flex items-center gap-1.5">
          <Menu
            label={
              <>
                <SlidersHorizontal class="size-3.5" aria-hidden="true" />
                Options
                <Show when={advanced() > 0}>
                  <span class="rounded-full bg-blue-100 px-1.5 text-[11px] font-semibold tabular-nums text-blue-700 dark:bg-blue-950 dark:text-blue-300">
                    {advanced()}
                  </span>
                </Show>
              </>
            }
          >
            <div class="flex w-60 flex-col gap-3 p-2">
              <Field label="Group paths">
                <select
                  value={filters().normalizeMode}
                  onChange={(e) => {
                    const value = e.currentTarget.value;
                    if (isNormalizeMode(value)) applyAndReaggregate({ normalizeMode: value });
                  }}
                  class={selectClass}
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
                  value={filters().topN}
                  onInput={(e) =>
                    setFilters({
                      topN: Math.min(500, Math.max(1, Number(e.currentTarget.value) || 1)),
                    })
                  }
                  class={cn(inputClass, ring, "w-full tabular-nums")}
                />
              </Field>
            </div>
          </Menu>
          <button
            type="button"
            data-testid="pm2-reset-filters"
            disabled={active() === 0}
            onClick={() => void resetPm2Filters()}
            title="Reset all filters"
            class={ghostButtonClass}
          >
            <RotateCcw class="size-3.5" aria-hidden="true" />
            Reset
            <Show when={active() > 0}>
              <span class="rounded-full bg-slate-900 px-1.5 text-[11px] font-semibold tabular-nums text-white dark:bg-white dark:text-slate-900">
                {active()}
              </span>
            </Show>
          </button>
        </div>
      </div>
      <Show when={methods().length > 0 || narrowed()}>
        <div class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
          <Show when={methods().length > 0}>
            <div class="flex items-center gap-2">
              <span class="text-xs text-slate-500 dark:text-slate-400">Methods</span>
              <MethodChips methods={methods()} />
              <Show when={filters().methods.length > 0}>
                <button
                  type="button"
                  onClick={() => setMethodFilter([])}
                  class="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
                >
                  Show all
                </button>
              </Show>
            </div>
          </Show>
          <Show when={narrowed()}>
            <p class="ml-auto text-xs text-slate-500 dark:text-slate-400" role="status">
              Showing{" "}
              <span class="font-semibold text-slate-800 tabular-nums dark:text-slate-100">
                {formatNum(filteredApi().matchedRequests)}
              </span>{" "}
              of {formatNum(totalRequests())} requests (
              {decimal(
                share() > 0 && share() < 0.1 ? "<0.1" : share().toFixed(share() >= 10 ? 0 : 1),
              )}
              %) in {formatNum(filteredApi().matchedEndpoints)} endpoints
            </p>
          </Show>
        </div>
      </Show>
    </div>
  );
}
