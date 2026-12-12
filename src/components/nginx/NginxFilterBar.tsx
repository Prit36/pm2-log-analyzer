import { createMemo, createSignal, For, Show } from "solid-js";
import ChevronDown from "@lucide/solid/icons/chevron-down";
import RotateCcw from "@lucide/solid/icons/rotate-ccw";
import Search from "@lucide/solid/icons/search";
import SlidersHorizontal from "@lucide/solid/icons/sliders-horizontal";
import X from "@lucide/solid/icons/x";
import { nginxState, nginxStore } from "../../store/nginxStore";
import { reaggregateNginx } from "../../hooks/useNginxParserWorker";
import { DEFAULT_NGINX_FILTERS } from "../../nginx/types";
import type { NginxFilters, NginxStatusFamily, NginxView } from "../../nginx/types";
import type { NormalizeMode } from "../../parser";
import { formatNum } from "../../utils/format";
import { cn } from "../../utils/cn";
import { ariaBool } from "../../utils/aria";
import { percent } from "./nginxUi";
import { Field, inputClass, Segmented } from "../ui/primitives";
import { MODE_THEME } from "../ui/theme";

const { setFilters, resetFilters, setActiveView } = nginxStore.getState();
const fieldClass = cn(inputClass, MODE_THEME.nginx.ring);
const normalizeModes: NormalizeMode[] = ["collapseIds", "stripQuery", "exact"];
const statusFamilies: NginxStatusFamily[] = ["all", "errors", "2xx", "3xx", "4xx", "5xx"];
const normalizeLabels = {
  collapseIds: "Collapse IDs",
  stripQuery: "Strip query",
  exact: "Exact path",
} satisfies Record<NormalizeMode, string>;

export function updateNginxFilters(patch: Partial<NginxFilters>): void {
  setFilters(patch);
  void reaggregateNginx();
}

/** Exact status code filter; a family filter would contradict it, so it resets. */
export function filterNginxStatusCode(statusCode: number): void {
  updateNginxFilters({ statusCode, statusFamily: "all" });
}

export function resetNginxFilters(): void {
  resetFilters();
  void reaggregateNginx();
}

function countMoreFilters(filters: NginxFilters): number {
  return (
    Number(filters.normalizeMode !== "collapseIds") +
    Number(filters.minMs > 0) +
    Number(filters.methods.length > 0) +
    Number(filters.dateFilter !== "all")
  );
}

type Chip = { key: string; label: string; clear: Partial<NginxFilters> };

function activeChips(filters: NginxFilters): Chip[] {
  const d = DEFAULT_NGINX_FILTERS;
  const chips: Chip[] = [];
  if (filters.query.trim())
    chips.push({ key: "query", label: `Search: ${filters.query.trim()}`, clear: { query: "" } });
  if (filters.statusCode !== 0)
    chips.push({ key: "code", label: `Status ${filters.statusCode}`, clear: { statusCode: 0 } });
  if (filters.statusFamily !== "all")
    chips.push({
      key: "family",
      label:
        filters.statusFamily === "errors" ? "Errors (4xx + 5xx)" : `Status ${filters.statusFamily}`,
      clear: { statusFamily: "all" },
    });
  if (filters.methods.length > 0)
    chips.push({ key: "methods", label: filters.methods.join(", "), clear: { methods: [] } });
  if (filters.dateFilter !== "all")
    chips.push({ key: "date", label: filters.dateFilter, clear: { dateFilter: "all" } });
  if (filters.minMs > 0)
    chips.push({ key: "minMs", label: `≥ ${formatNum(filters.minMs)} ms`, clear: { minMs: 0 } });
  if (filters.normalizeMode !== d.normalizeMode)
    chips.push({
      key: "normalize",
      label: normalizeLabels[filters.normalizeMode],
      clear: { normalizeMode: d.normalizeMode },
    });
  return chips;
}

function ActiveFilters() {
  const chips = createMemo(() => activeChips(nginxState.filters));
  const matched = () => nginxState.result?.summary.count ?? 0;
  const total = () => nginxState.result?.diagnostics.matchedLines ?? 0;
  return (
    <Show when={chips().length > 0}>
      <div data-testid="nginx-active-filters" class="flex flex-wrap items-center gap-1.5 pb-2.5">
        <span class="mr-1 text-xs text-slate-500 dark:text-slate-400">
          Showing{" "}
          <span class="font-semibold text-slate-700 dark:text-slate-200">
            {formatNum(matched())}
          </span>{" "}
          of {formatNum(total())} requests ({percent(matched(), total())})
        </span>
        <For each={chips()}>
          {(chip) => (
            <span class="inline-flex max-w-72 items-center gap-1 rounded-full bg-violet-50 py-0.5 pr-1 pl-2 text-[11px] font-medium text-violet-700 ring-1 ring-violet-200 dark:bg-violet-950/50 dark:text-violet-300 dark:ring-violet-900">
              <span class="truncate">{chip.label}</span>
              <button
                type="button"
                aria-label={`Remove filter ${chip.label}`}
                onClick={() => updateNginxFilters(chip.clear)}
                class="rounded-full p-0.5 hover:bg-violet-200 dark:hover:bg-violet-900"
              >
                <X class="size-3" aria-hidden="true" />
              </button>
            </span>
          )}
        </For>
      </div>
    </Show>
  );
}

const VIEWS: { value: NginxView; label: string; count?: () => number }[] = [
  { value: "endpoints", label: "Endpoints", count: () => nginxState.result?.endpointCount ?? 0 },
  { value: "traffic", label: "Traffic" },
  { value: "clients", label: "Clients", count: () => nginxState.result?.clientCount ?? 0 },
  { value: "referrers", label: "Referrers", count: () => nginxState.result?.referrerCount ?? 0 },
  {
    value: "userAgents",
    label: "User agents",
    count: () => nginxState.result?.userAgentCount ?? 0,
  },
];

function ViewTabs() {
  return (
    <nav
      aria-label="Nginx analysis views"
      class="-mx-1 flex gap-1 overflow-x-auto border-b border-slate-200 [scrollbar-width:none] lg:hidden dark:border-slate-800"
    >
      <For each={VIEWS}>
        {(view) => {
          const active = () => nginxState.activeView === view.value;
          return (
            <button
              type="button"
              data-testid={`nginx-view-${view.value}`}
              aria-current={active() ? "page" : undefined}
              onClick={() => setActiveView(view.value)}
              class={cn(
                "flex shrink-0 items-center gap-1.5 px-2.5 py-2.5 text-[13px] font-medium",
                active()
                  ? MODE_THEME.nginx.tabActive
                  : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200",
              )}
            >
              {view.label}
              <Show when={view.count}>
                {(count) => (
                  <span
                    class={cn(
                      "rounded-full px-1.5 text-[10px] font-medium tabular-nums",
                      active()
                        ? "bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-300"
                        : "bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400",
                    )}
                  >
                    {formatNum(count()())}
                  </span>
                )}
              </Show>
            </button>
          );
        }}
      </For>
    </nav>
  );
}

function toggleMethod(filters: NginxFilters, method: string): string[] {
  if (method === "All") return [];
  if (filters.methods.length === 0) return [method];
  return filters.methods.includes(method)
    ? filters.methods.filter((value) => value !== method)
    : [...filters.methods, method];
}

export function NginxFilterBar() {
  const filters = () => nginxState.filters;
  const dates = () => nginxState.result?.dates;
  const methods = () => nginxState.result?.methods;
  const extraCount = () => countMoreFilters(filters());
  const [expanded, setExpanded] = createSignal(countMoreFilters(nginxStore.getState().filters) > 0);
  const hasTiming = () =>
    (nginxState.result?.summary.requestTime.count ?? 0) > 0 ||
    (nginxState.result?.summary.upstreamTime.count ?? 0) > 0 ||
    filters().minMs > 0 ||
    filters().metric !== "request";
  const changed = () => {
    const f = filters();
    return (
      extraCount() > 0 ||
      f.query !== "" ||
      f.statusFamily !== "all" ||
      f.statusCode !== 0 ||
      f.metric !== "request" ||
      f.sortKey !== "count" ||
      f.sortDir !== "desc" ||
      f.topN !== 50
    );
  };
  return (
    <section
      aria-label="Nginx filters"
      class="z-20 -mx-4 border-b border-slate-200 bg-slate-50/90 px-4 backdrop-blur md:sticky md:top-0 lg:-mx-8 lg:px-8 dark:border-slate-800 dark:bg-slate-950/85"
    >
      <ViewTabs />
      <fieldset
        disabled={nginxState.isParsing}
        class="flex flex-wrap items-center gap-2 py-2.5 disabled:opacity-50"
      >
        <label class="relative min-w-[14rem] flex-1">
          <span class="sr-only">Search paths or client IPs</span>
          <Search
            class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-slate-400"
            aria-hidden="true"
          />
          <input
            type="search"
            data-testid="nginx-filter-search"
            class={cn(fieldClass, "w-full pl-8")}
            placeholder="Search paths or client IPs"
            title="Search a path or IP. Use ip:ADDRESS /path to combine an exact client with a path."
            value={filters().query}
            onInput={(event) => updateNginxFilters({ query: event.currentTarget.value })}
          />
        </label>
        <Segmented
          label="Status"
          testId="nginx-filter-status"
          activeClass={MODE_THEME.nginx.segActive}
          value={filters().statusFamily}
          options={statusFamilies.map((value) => ({
            value,
            label: value === "all" ? "All status" : value === "errors" ? "Errors" : value,
          }))}
          onChange={(statusFamily) => updateNginxFilters({ statusFamily, statusCode: 0 })}
        />
        <Show when={hasTiming()}>
          <Segmented
            label="Timing metric"
            testId="nginx-filter-metric"
            activeClass={MODE_THEME.nginx.segActive}
            value={filters().metric}
            options={[
              { value: "request", label: "Request time" },
              { value: "upstream", label: "Upstream time" },
            ]}
            onChange={(metric) => updateNginxFilters({ metric })}
          />
        </Show>
        <button
          type="button"
          data-testid="nginx-more-filters"
          aria-expanded={ariaBool(expanded())}
          aria-controls="nginx-extra-filters"
          onClick={() => setExpanded(!expanded())}
          class="inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-[13px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
        >
          <SlidersHorizontal class="size-3.5" aria-hidden="true" />
          More
          <Show when={extraCount() > 0}>
            <span class="rounded-full bg-violet-100 px-1.5 text-[10px] text-violet-700 dark:bg-violet-950 dark:text-violet-300">
              {extraCount()}
            </span>
          </Show>
          <ChevronDown
            class={cn("size-3 transition-transform", expanded() && "rotate-180")}
            aria-hidden="true"
          />
        </button>
        <Show when={changed()}>
          <button
            type="button"
            data-testid="nginx-reset-filters"
            onClick={resetNginxFilters}
            class="ml-auto inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium text-slate-600 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <RotateCcw class="size-3.5" aria-hidden="true" />
            Reset
          </button>
        </Show>
      </fieldset>
      <ActiveFilters />
      <Show when={expanded()}>
        <fieldset
          id="nginx-extra-filters"
          disabled={nginxState.isParsing}
          class="flex flex-wrap items-end gap-4 border-t border-slate-200/70 py-2.5 disabled:opacity-50 dark:border-slate-800"
        >
          <Field label="Group paths">
            <select
              class={fieldClass}
              value={filters().normalizeMode}
              onChange={(event) => {
                const value = event.currentTarget.value;
                const mode = normalizeModes.find((entry) => entry === value);
                if (mode) updateNginxFilters({ normalizeMode: mode });
              }}
            >
              <option value="collapseIds">Collapse IDs</option>
              <option value="stripQuery">Strip query</option>
              <option value="exact">Exact path</option>
            </select>
          </Field>
          <Show when={hasTiming()}>
            <Field label="Slower than (ms)">
              <input
                data-testid="nginx-filter-min-ms"
                class={cn(fieldClass, "w-24")}
                type="number"
                min={0}
                value={filters().minMs}
                onChange={(event) =>
                  updateNginxFilters({
                    minMs: Math.max(0, Number(event.currentTarget.value) || 0),
                  })
                }
              />
            </Field>
          </Show>
          <Show
            when={dates()?.length && ((dates()?.length ?? 0) > 1 || filters().dateFilter !== "all")}
          >
            <Field label="Day · log-local time">
              <select
                data-testid="nginx-filter-date"
                class={fieldClass}
                value={filters().dateFilter}
                onChange={(event) => updateNginxFilters({ dateFilter: event.currentTarget.value })}
              >
                <option value="all">All days ({dates()?.length ?? 0})</option>
                <For each={dates() ?? []}>{(date) => <option value={date}>{date}</option>}</For>
              </select>
            </Field>
          </Show>
          <Show when={(methods()?.length ?? 0) > 1 || filters().methods.length > 0}>
            <div class="flex flex-col gap-1">
              <span class="text-[11px] font-semibold tracking-wider text-slate-500 uppercase dark:text-slate-400">
                Methods
              </span>
              <div class="flex flex-wrap items-center gap-1.5">
                <For each={["All", ...(methods() ?? [])]}>
                  {(method) => {
                    const active = () => {
                      const selected = filters().methods;
                      return method === "All"
                        ? selected.length === 0
                        : selected.length === 0 || selected.includes(method);
                    };
                    return (
                      <button
                        type="button"
                        aria-pressed={ariaBool(active())}
                        onClick={() =>
                          updateNginxFilters({ methods: toggleMethod(filters(), method) })
                        }
                        class={cn(
                          "h-7 rounded-md px-2 font-mono-data text-[11px] font-semibold ring-1",
                          active()
                            ? "bg-violet-50 text-violet-700 ring-violet-200 dark:bg-violet-950/60 dark:text-violet-300 dark:ring-violet-800"
                            : "text-slate-500 ring-slate-200 dark:text-slate-400 dark:ring-slate-700",
                        )}
                      >
                        {method}
                      </button>
                    );
                  }}
                </For>
              </div>
            </div>
          </Show>
        </fieldset>
      </Show>
    </section>
  );
}
