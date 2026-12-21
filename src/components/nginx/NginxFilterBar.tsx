import { For, Show } from "solid-js";
import { filterNginx, resetNginxFilters } from "../../hooks/useNginxParserWorker";
import { statusText } from "../../nginx/describe";
import { countActiveNginxFilters } from "../../nginx/types";
import type { NormalizeMode, StatusFamily } from "../../parser";
import { nginxState, nginxStore, NGINX_VIEWS } from "../../store/nginxStore";
import { formatDate } from "../../utils/format";
import {
  filterBarClass,
  FilterSelect,
  PickedChip,
  ResetButton,
  ToggleChip,
  ViewTabs,
} from "../ui/filters";
import { MinMsField, SearchInput, Segmented } from "../ui/primitives";
import { MODE_THEME } from "../ui/theme";
import { NGINX_VIEW_INFO } from "./views";

const { setActiveView } = nginxStore.getState();

const GROUPINGS: { value: NormalizeMode; label: string }[] = [
  { value: "collapseIds", label: "Group by route" },
  { value: "stripQuery", label: "Group by path" },
  { value: "exact", label: "Exact URLs" },
];

/** The index is the family's place in `familyCounts`. */
const FAMILIES: [StatusFamily, number][] = [
  ["2xx", 2],
  ["3xx", 3],
  ["4xx", 4],
  ["5xx", 5],
];

export function NginxViewTabs() {
  return (
    <ViewTabs
      mode="nginx"
      label="Nginx views"
      views={NGINX_VIEWS}
      info={NGINX_VIEW_INFO}
      active={nginxState.activeView}
      onSelect={setActiveView}
    />
  );
}

export function NginxFilterBar() {
  const filters = () => nginxState.filters;
  const dates = () => nginxState.result?.dates ?? [];
  const methods = () => nginxState.result?.methods ?? [];
  const familyCounts = () => nginxState.result?.familyCounts ?? [];
  const timings = () => {
    const summary = nginxState.result?.summary;
    const request = (summary?.requestTime.count ?? 0) > 0;
    const upstream = (summary?.upstreamTime.count ?? 0) > 0;
    return { any: request || upstream || filters().minMs > 0, both: request && upstream };
  };

  return (
    <fieldset disabled={nginxState.isParsing} class={filterBarClass}>
      <div class="flex flex-wrap items-center gap-2">
        <SearchInput
          label="Search paths or client IPs"
          testId="nginx-filter-search"
          value={filters().query}
          onInput={(query) => filterNginx({ query })}
          ring={MODE_THEME.nginx.ring}
          shortcut
          class="min-w-56 flex-1 max-sm:w-full max-sm:flex-none"
        />
        <Show when={methods().length > 1 || filters().methods.length > 0}>
          <FilterSelect
            mode="nginx"
            label="Method"
            idle="all"
            value={filters().methods[0] ?? "all"}
            onChange={(method) => filterNginx({ methods: method === "all" ? [] : [method] })}
            options={[
              { value: "all", label: "All methods" },
              ...methods().map((method) => ({ value: method, label: method })),
            ]}
          />
        </Show>
        <Show when={dates().length > 1 || filters().dateFilter !== "all"}>
          <FilterSelect
            mode="nginx"
            label="Date"
            testId="nginx-filter-date"
            idle="all"
            value={filters().dateFilter}
            onChange={(dateFilter) => filterNginx({ dateFilter })}
            options={[
              { value: "all", label: "All days" },
              ...dates().map((date) => ({ value: date, label: formatDate(date) })),
            ]}
          />
        </Show>
        <FilterSelect
          mode="nginx"
          label="Path grouping"
          idle="collapseIds"
          value={filters().normalizeMode}
          onChange={(picked) => {
            const mode = GROUPINGS.find(({ value }) => value === picked);
            if (mode) filterNginx({ normalizeMode: mode.value });
          }}
          options={GROUPINGS}
        />
        <Show when={timings().both || filters().metric === "upstream"}>
          <Segmented
            label="Timing"
            testId="nginx-filter-metric"
            activeClass={MODE_THEME.nginx.segActive}
            value={filters().metric}
            options={[
              { value: "request", label: "Request time" },
              { value: "upstream", label: "Upstream time" },
            ]}
            onChange={(metric) => filterNginx({ metric })}
          />
        </Show>
        <Show when={timings().any}>
          <MinMsField
            label="Minimum duration"
            testId="nginx-filter-min-ms"
            class="focus-within:border-violet-500 focus-within:ring-violet-500/20"
            value={filters().minMs}
            onChange={(minMs) => filterNginx({ minMs })}
          />
        </Show>
      </div>
      <div class="flex min-h-7 flex-wrap items-center gap-1">
        <div
          role="group"
          aria-label="Status"
          data-testid="nginx-filter-status"
          class="flex flex-wrap gap-1"
        >
          <ToggleChip
            mode="nginx"
            label="All status"
            count={familyCounts().reduce((sum, count) => sum + count, 0)}
            active={filters().statusFamily === "all" && filters().statusCode === 0}
            onClick={() => filterNginx({ statusFamily: "all", statusCode: 0 })}
          />
          <For each={FAMILIES}>
            {([family, index]) => {
              const active = () => filters().statusFamily === family;
              const count = () => familyCounts()[index] ?? 0;
              return (
                <Show when={count() > 0 || active()}>
                  <ToggleChip
                    mode="nginx"
                    label={family}
                    count={count()}
                    active={active()}
                    onClick={() =>
                      filterNginx({ statusFamily: active() ? "all" : family, statusCode: 0 })
                    }
                  />
                </Show>
              );
            }}
          </For>
        </div>
        <Show when={filters().statusCode}>
          {(status) => (
            <PickedChip
              label={`${status()} ${statusText(status())}`}
              onRemove={() => filterNginx({ statusCode: 0 })}
            />
          )}
        </Show>
        <For each={filters().focus}>
          {(focus) => (
            <PickedChip
              label={focus.label}
              onRemove={() =>
                filterNginx({ focus: filters().focus.filter((other) => other !== focus) })
              }
            />
          )}
        </For>
        <ResetButton
          active={countActiveNginxFilters(filters())}
          onClick={resetNginxFilters}
          testId="nginx-reset-filters"
        />
      </div>
    </fieldset>
  );
}
