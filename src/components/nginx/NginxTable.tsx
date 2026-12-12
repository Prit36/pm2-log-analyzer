import { createMemo, createSignal, For, Show } from "solid-js";
import { Dynamic, type JSX } from "@solidjs/web";
import ArrowDown from "@lucide/solid/icons/arrow-down";
import ArrowUp from "@lucide/solid/icons/arrow-up";
import ArrowUpDown from "@lucide/solid/icons/arrow-up-down";
import Search from "@lucide/solid/icons/search";
import X from "@lucide/solid/icons/x";
import { formatNum } from "../../utils/format";
import { cn } from "../../utils/cn";
import { VirtualList } from "../ui/VirtualList";
import { panelClass, panelTitleClass } from "./nginxUi";

export type NginxColumn<T> = {
  id: string;
  label: string;
  /** CSS grid track, e.g. "minmax(200px,1fr)" or "90px". */
  width: string;
  align?: "right";
  title?: string;
  /** Sortable when present. Strings sort ascending first, numbers descending. */
  sort?: (row: T) => number | string;
  render: (row: T, index: number) => JSX.Element;
};

type SortState = { id: string; dir: "asc" | "desc" };

const ROW_HEIGHT = 36;

function compareValues(a: number | string, b: number | string): number {
  if (String(a) === a || String(b) === b) return String(a).localeCompare(String(b));
  return Number(a) - Number(b);
}

/** Client-side sortable, searchable, virtualized table for the capped breakdown lists. */
export function NginxTable<T>(props: {
  title: string;
  /** Distinct values before the core's top-N cap. */
  total: number;
  rows: T[];
  columns: NginxColumn<T>[];
  defaultSort: SortState;
  searchText?: (row: T) => string;
  searchPlaceholder?: string;
  toolbar?: JSX.Element;
  minWidth: number;
  emptyText?: string;
  maxHeight?: number;
  testId?: string;
}) {
  const [sort, setSort] = createSignal<SortState>(props.defaultSort);
  const [query, setQuery] = createSignal("");
  const placeholder = () => props.searchPlaceholder ?? "Filter rows…";
  const visible = createMemo(() => {
    const needle = query().trim().toLowerCase();
    const searchText = props.searchText;
    const rows = props.rows;
    const filtered =
      needle && searchText
        ? rows.filter((row) => searchText(row).toLowerCase().includes(needle))
        : rows;
    const current = sort();
    const column = props.columns.find((entry) => entry.id === current.id);
    if (!column?.sort) return filtered;
    const key = column.sort;
    const sign = current.dir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => sign * compareValues(key(a), key(b)));
  });
  const grid = () => props.columns.map((column) => column.width).join(" ");
  const toggleSort = (column: NginxColumn<T>) => {
    const key = column.sort;
    if (!key) return;
    const current = sort();
    if (current.id === column.id) {
      setSort({ id: column.id, dir: current.dir === "desc" ? "asc" : "desc" });
      return;
    }
    const sample = props.rows[0];
    const textual = sample !== undefined && String(key(sample)) === key(sample);
    setSort({ id: column.id, dir: textual ? "asc" : "desc" });
  };
  return (
    <section class={panelClass} data-testid={props.testId}>
      <div class="flex flex-wrap items-center gap-2 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
        <h2 class={cn(panelTitleClass, "mr-auto")}>
          {props.title}{" "}
          <span class="ml-1 text-xs font-normal text-slate-500 tabular-nums dark:text-slate-400">
            {visible().length !== props.rows.length
              ? `${formatNum(visible().length)} matching of ${formatNum(props.rows.length)}`
              : props.total > props.rows.length
                ? `top ${formatNum(props.rows.length)} of ${formatNum(props.total)}`
                : formatNum(props.rows.length)}
          </span>
        </h2>
        {props.toolbar}
        <Show when={props.searchText}>
          <label class="relative w-full sm:w-56">
            <span class="sr-only">{placeholder()}</span>
            <Search
              class="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <input
              type="text"
              value={query()}
              onInput={(event) => setQuery(event.currentTarget.value)}
              placeholder={placeholder()}
              class="h-8 w-full rounded-md border border-slate-200 bg-white pr-7 pl-7 text-[13px] text-slate-800 outline-none focus:border-violet-500 focus:ring-2 focus:ring-violet-500/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
            <Show when={query()}>
              <button
                type="button"
                aria-label="Clear row filter"
                onClick={() => setQuery("")}
                class="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              >
                <X class="size-3" aria-hidden="true" />
              </button>
            </Show>
          </label>
        </Show>
      </div>
      <div class="overflow-x-auto" role="table" aria-label={props.title}>
        <div style={{ "min-width": `${props.minWidth}px` }}>
          <div
            role="row"
            style={{ "grid-template-columns": grid() }}
            class="grid h-9 items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-950/50 dark:text-slate-400"
          >
            <For each={props.columns}>
              {(column) => {
                const active = () => sort().id === column.id;
                return (
                  <Show
                    when={column.sort}
                    fallback={
                      <span
                        role="columnheader"
                        title={column.title}
                        class={cn("truncate", column.align === "right" && "text-right")}
                      >
                        {column.label}
                      </span>
                    }
                  >
                    <button
                      type="button"
                      role="columnheader"
                      title={column.title}
                      aria-sort={
                        active() ? (sort().dir === "desc" ? "descending" : "ascending") : "none"
                      }
                      onClick={() => toggleSort(column)}
                      class={cn(
                        "group flex min-w-0 items-center gap-1 hover:text-slate-800 dark:hover:text-slate-200",
                        column.align === "right" && "justify-end",
                        active() && "text-violet-700 dark:text-violet-300",
                      )}
                    >
                      <span class="truncate">{column.label}</span>
                      <Dynamic
                        component={
                          !active() ? ArrowUpDown : sort().dir === "desc" ? ArrowDown : ArrowUp
                        }
                        class={cn(
                          "size-3 shrink-0",
                          !active() && "opacity-0 group-hover:opacity-60",
                        )}
                        aria-hidden="true"
                      />
                    </button>
                  </Show>
                );
              }}
            </For>
          </div>
          <Show when={visible().length > 0}>
            <VirtualList
              items={visible()}
              rowHeight={ROW_HEIGHT}
              overscan={8}
              height={Math.min(props.maxHeight ?? 576, visible().length * ROW_HEIGHT)}
            >
              {(row, index) => (
                <div
                  role="row"
                  style={{ "grid-template-columns": grid() }}
                  class="grid h-full items-center gap-3 border-b border-slate-100 px-4 text-[13px] tabular-nums text-slate-700 hover:bg-violet-50/40 dark:border-slate-800 dark:text-slate-200 dark:hover:bg-violet-950/20"
                >
                  <For each={props.columns}>
                    {(column) => (
                      <div
                        role="cell"
                        class={cn("min-w-0", column.align === "right" && "text-right")}
                      >
                        {column.render(row(), index)}
                      </div>
                    )}
                  </For>
                </div>
              )}
            </VirtualList>
          </Show>
        </div>
      </div>
      <Show when={visible().length === 0}>
        <p class="px-3 py-8 text-center text-xs text-slate-500 dark:text-slate-400">
          {props.rows.length === 0
            ? "No requests match these filters."
            : (props.emptyText ?? "No matching rows.")}
        </p>
      </Show>
    </section>
  );
}
