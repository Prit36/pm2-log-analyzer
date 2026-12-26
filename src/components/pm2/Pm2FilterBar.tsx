import { formatShare, formatDate, formatNum } from "../../preferences/numbers";
import { applyFilters, resetFilters } from "../../session/reports";
import { For, Show } from "solid-js";
import { RotateCcw, SlidersHorizontal } from "../ui/icons";
import { countActivePm2Filters, type Pm2Filters } from "../../pm2/types";
import { NORMALIZE_MODES, STATUS_FAMILIES } from "../../logs/requests";
import { pm2State, pm2Store } from "../../store/pm2Store";
import { ariaBool } from "../../utils/aria";
import { cn } from "../../utils/cn";
import { KIND_THEME } from "../ui/theme";
import {
  Field,
  ghostButtonClass,
  inputClass,
  Menu,
  MinMsField,
  SearchInput,
} from "../ui/primitives";
import { filteredEndpoints } from "../../store/pm2Rows";

const ring = KIND_THEME.pm2.ring;
const selectClass = cn(inputClass, ring);

const { setFilters } = pm2Store.getState();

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

const apply = (patch: Partial<Pm2Filters>) => void applyFilters("pm2", patch);

/** Picks methods one by one; none shows all. */
function toggleMethod(method: string) {
  const { methods } = pm2Store.getState().filters;
  const others = methods.filter((other) => other !== method);
  setFilters({ methods: others.length < methods.length ? others : [...methods, method] });
}

function MethodChips(props: { methods: string[] }) {
  const selected = () => pm2State.filters.methods;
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
              onClick={() => toggleMethod(m)}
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
export function Pm2FilterBar() {
  const filters = () => pm2State.filters;
  const methods = () => pm2State.result?.methods ?? [];
  const dates = () => pm2State.result?.dates ?? [];
  const totalRequests = () => pm2State.result?.summary.matched ?? 0;
  const active = () => countActivePm2Filters(filters());
  const narrowed = () => {
    const f = filters();
    return f.query.trim() !== "" || f.statusFamily !== "all" || f.minMs > 0 || f.methods.length > 0;
  };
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
            const picked = e.currentTarget.value;
            apply({ statusFamily: STATUS_FAMILIES.find((family) => family === picked) ?? "all" });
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
            onChange={(e) => apply({ dateFilter: e.currentTarget.value })}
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
          onChange={(minMs) => apply({ minMs })}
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
                    const picked = e.currentTarget.value;
                    const normalizeMode = NORMALIZE_MODES.find((mode) => mode === picked);
                    if (normalizeMode) apply({ normalizeMode });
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
            onClick={() => void resetFilters("pm2")}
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
                  onClick={() => setFilters({ methods: [] })}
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
                {formatNum(filteredEndpoints().matchedRequests)}
              </span>{" "}
              of {formatNum(totalRequests())} requests (
              {formatShare(filteredEndpoints().matchedRequests, totalRequests())}) in{" "}
              {formatNum(filteredEndpoints().matchedEndpoints)} endpoints
            </p>
          </Show>
        </div>
      </Show>
    </div>
  );
}
