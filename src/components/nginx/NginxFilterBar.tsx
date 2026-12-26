import { For, Show } from "solid-js";
import { applyFilters, resetFilters } from "../../session/reports";
import { statusText } from "../../nginx/describe";
import { countActiveNginxFilters } from "../../nginx/types";
import type { NormalizeMode, StatusFamily } from "../../logs/requests";
import { nginxState, nginxStore, NGINX_VIEWS } from "../../store/nginxStore";
import { formatDate } from "../../preferences/numbers";
import {
  filterBarClass,
  FilterSelect,
  PickedChip,
  ResetButton,
  ToggleChip,
  ViewTabs,
} from "../ui/filters";
import { MinMsField, SearchInput, Segmented } from "../ui/primitives";
import { KIND_THEME } from "../ui/theme";
import { NGINX_VIEW_INFO } from "./views";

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
      kind="nginx"
      label="Nginx views"
      views={NGINX_VIEWS}
      info={NGINX_VIEW_INFO}
      active={nginxState.activeView}
      onSelect={nginxStore.getState().setActiveView}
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
    <div class={filterBarClass}>
      <div class="flex flex-wrap items-center gap-2">
        <SearchInput
          label="Search paths or client IPs"
          testId="nginx-filter-search"
          value={filters().query}
          onInput={(query) => applyFilters("nginx", { query })}
          ring={KIND_THEME.nginx.ring}
          shortcut
          class="min-w-56 flex-1 max-sm:w-full max-sm:flex-none"
        />
        <Show when={methods().length > 1 || filters().methods.length > 0}>
          <FilterSelect
            kind="nginx"
            label="Method"
            idle="all"
            value={filters().methods[0] ?? "all"}
            onChange={(method) =>
              applyFilters("nginx", { methods: method === "all" ? [] : [method] })
            }
            options={[
              { value: "all", label: "All methods" },
              ...methods().map((method) => ({ value: method, label: method })),
            ]}
          />
        </Show>
        <Show when={dates().length > 1 || filters().dateFilter !== "all"}>
          <FilterSelect
            kind="nginx"
            label="Date"
            testId="nginx-filter-date"
            idle="all"
            value={filters().dateFilter}
            onChange={(dateFilter) => applyFilters("nginx", { dateFilter })}
            options={[
              { value: "all", label: "All days" },
              ...dates().map((date) => ({ value: date, label: formatDate(date) })),
            ]}
          />
        </Show>
        <FilterSelect
          kind="nginx"
          label="Path grouping"
          idle="collapseIds"
          value={filters().normalizeMode}
          onChange={(picked) => {
            const mode = GROUPINGS.find(({ value }) => value === picked);
            if (mode) applyFilters("nginx", { normalizeMode: mode.value });
          }}
          options={GROUPINGS}
        />
        <Show when={timings().both || filters().metric === "upstream"}>
          <Segmented
            label="Timing"
            testId="nginx-filter-metric"
            activeClass={KIND_THEME.nginx.segActive}
            value={filters().metric}
            options={[
              { value: "request", label: "Request time" },
              { value: "upstream", label: "Upstream time" },
            ]}
            onChange={(metric) => applyFilters("nginx", { metric })}
          />
        </Show>
        <Show when={timings().any}>
          <MinMsField
            label="Minimum duration"
            testId="nginx-filter-min-ms"
            class="focus-within:border-violet-500 focus-within:ring-violet-500/20"
            value={filters().minMs}
            onChange={(minMs) => applyFilters("nginx", { minMs })}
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
            kind="nginx"
            label="All status"
            count={familyCounts().reduce((sum, count) => sum + count, 0)}
            active={filters().statusFamily === "all" && filters().statusCode === 0}
            onClick={() => applyFilters("nginx", { statusFamily: "all", statusCode: 0 })}
          />
          <For each={FAMILIES}>
            {([family, index]) => {
              const active = () => filters().statusFamily === family;
              const count = () => familyCounts()[index] ?? 0;
              return (
                <Show when={count() > 0 || active()}>
                  <ToggleChip
                    kind="nginx"
                    label={family}
                    count={count()}
                    active={active()}
                    onClick={() =>
                      applyFilters("nginx", {
                        statusFamily: active() ? "all" : family,
                        statusCode: 0,
                      })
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
              onRemove={() => applyFilters("nginx", { statusCode: 0 })}
            />
          )}
        </Show>
        <For each={filters().focus}>
          {(focus) => (
            <PickedChip
              label={focus.label}
              onRemove={() =>
                applyFilters("nginx", { focus: filters().focus.filter((other) => other !== focus) })
              }
            />
          )}
        </For>
        <ResetButton
          active={countActiveNginxFilters(filters())}
          onClick={() => resetFilters("nginx")}
          testId="nginx-reset-filters"
        />
      </div>
    </div>
  );
}
