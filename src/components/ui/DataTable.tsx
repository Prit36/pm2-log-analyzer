import { createMemo, createRoot, createSignal, For, Show } from "solid-js";
import { Dynamic, type JSX } from "@solidjs/web";
import ArrowDown from "@lucide/solid/icons/arrow-down";
import ArrowUpDown from "@lucide/solid/icons/arrow-up-down";
import type { AppMode } from "../../store/appModeStore";
import { ariaBool } from "../../utils/aria";
import { cn } from "../../utils/cn";
import { EmptyNote } from "./primitives";
import { MODE_THEME, rowPx } from "./theme";
import { VirtualList, type VirtualListApi } from "./VirtualList";

export type Column<T> = {
  id: string;
  label: string;
  /** CSS grid track, such as "minmax(0,1fr)" or "90px". */
  width: string;
  align?: "right";
  title?: string;
  /** Sortable when present. Text sorts A to Z first, numbers largest first. */
  sort?: (row: T) => number | string;
  render: (row: T, index: number) => JSX.Element;
};

/**
 * A value every row of a table reads, such as the largest count its bars are drawn against:
 * worked out once per result, and only while a table shows it. For module-level columns.
 */
export function shared<T>(compute: () => T): () => T {
  return createRoot(() => createMemo(compute, { lazy: true }));
}

type SortState = { id: string; dir: "asc" | "desc" };

export type SortedRows<T> = {
  rows: () => readonly T[];
  state: () => SortState;
  toggle: (column: Column<T>) => void;
};

/** The rows in the order the table's headers pick; views share it with their detail drawer. */
export function createSortedRows<T>(
  source: () => readonly T[],
  columns: Column<T>[],
  initial: SortState,
): SortedRows<T> {
  const [state, setState] = createSignal<SortState>(initial);
  const rows = createMemo(() => {
    const { id, dir } = state();
    const key = columns.find((column) => column.id === id)?.sort;
    if (!key) return source();
    const sign = dir === "asc" ? 1 : -1;
    const keyed = source().map((row) => ({ row, value: key(row) }));
    keyed.sort(
      (a, b) =>
        sign *
        (typeof a.value === "string" || typeof b.value === "string"
          ? String(a.value).localeCompare(String(b.value))
          : a.value - b.value),
    );
    return keyed.map(({ row }) => row);
  });
  return {
    rows,
    state,
    toggle: (column) => {
      const first = source()[0];
      const textual = first !== undefined && typeof column.sort?.(first) === "string";
      setState((current) =>
        current.id === column.id
          ? { id: column.id, dir: current.dir === "desc" ? "asc" : "desc" }
          : { id: column.id, dir: textual ? "asc" : "desc" },
      );
    },
  };
}

const SELECTED = {
  pm2: "bg-blue-50 shadow-[inset_3px_0_0_var(--color-blue-600)] dark:bg-blue-950/40 dark:shadow-[inset_3px_0_0_var(--color-blue-400)]",
  mongo:
    "bg-emerald-50 shadow-[inset_3px_0_0_var(--color-emerald-600)] dark:bg-emerald-950/40 dark:shadow-[inset_3px_0_0_var(--color-emerald-400)]",
  nginx:
    "bg-violet-50 shadow-[inset_3px_0_0_var(--color-violet-600)] dark:bg-violet-950/40 dark:shadow-[inset_3px_0_0_var(--color-violet-400)]",
} satisfies Record<AppMode, string>;

/**
 * A virtualized table with sortable headers. Rows open with a click or Enter, and the arrow
 * keys move between them.
 */
export function DataTable<T>(props: {
  mode: AppMode;
  label: string;
  rows: readonly T[];
  columns: Column<T>[];
  sort?: SortedRows<T>;
  rowKey: (row: T) => string;
  selectedKey?: string | undefined;
  onSelect?: (row: T) => void;
  rowHeight?: number;
  /** Rows shown before the table scrolls. */
  maxRows?: number;
  /** Narrower screens scroll the table sideways. */
  minWidth: number;
  empty: string;
  testId?: string;
}) {
  let list: VirtualListApi | undefined;
  const rowHeight = () => rowPx(props.rowHeight ?? 40);
  const maxHeight = () => (props.maxRows ?? 14) * (props.rowHeight ?? 40);
  const height = () => props.rows.length * rowHeight();
  const grid = () => props.columns.map((column) => column.width).join(" ");

  const onKeyDown = (e: KeyboardEvent & { currentTarget: HTMLDivElement }) => {
    if (!props.onSelect || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    const row = e.target instanceof HTMLElement && e.target.closest<HTMLElement>("[data-row]");
    if (!row) return;
    e.preventDefault();
    const next = Number(row.dataset.row) + (e.key === "ArrowDown" ? 1 : -1);
    const item = props.rows[next];
    if (item === undefined) return;
    const container = e.currentTarget;
    list?.scrollToRow(next);
    // With a drawer open the selection follows the focus, so it can be read row by row.
    if (props.selectedKey !== undefined) props.onSelect(item);
    requestAnimationFrame(() =>
      container.querySelector<HTMLElement>(`[data-row="${next}"]`)?.focus(),
    );
  };

  return (
    <Show when={props.rows.length > 0} fallback={<EmptyNote>{props.empty}</EmptyNote>}>
      <div
        role="table"
        aria-label={props.label}
        data-testid={props.testId}
        class="relative overflow-x-auto"
        onKeyDown={onKeyDown}
      >
        <div style={{ "min-width": `${props.minWidth}px` }}>
          <div
            role="row"
            style={{ "grid-template-columns": grid() }}
            class={cn(
              "grid h-9 items-center gap-x-4 border-b border-slate-200 bg-slate-50 pr-4 pl-4 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-950/50 dark:text-slate-400",
              // The width of the rows' scrollbar, so the columns line up.
              height() > maxHeight() && "pr-6",
            )}
          >
            <For each={props.columns}>
              {(column) => (
                <HeaderCell
                  column={column}
                  sort={props.sort}
                  accent={MODE_THEME[props.mode].text}
                />
              )}
            </For>
          </div>
          <VirtualList
            items={props.rows}
            rowHeight={rowHeight()}
            height={Math.min(maxHeight(), height())}
            api={(api) => {
              list = api;
            }}
          >
            {(row, index) => {
              const selected = () => props.selectedKey === props.rowKey(row());
              return (
                <div
                  role="row"
                  data-row={index}
                  tabindex={props.onSelect ? "0" : undefined}
                  aria-selected={props.onSelect ? ariaBool(selected()) : undefined}
                  onClick={() => props.onSelect?.(row())}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && e.target === e.currentTarget) props.onSelect?.(row());
                  }}
                  style={{ "grid-template-columns": grid() }}
                  class={cn(
                    "grid h-full items-center gap-x-4 border-b border-slate-100 px-4 text-[13px] transition-[background-color] text-slate-700 tabular-nums focus-visible:outline-offset-[-2px] dark:border-slate-800/70 dark:text-slate-300",
                    props.onSelect && "cursor-pointer",
                    selected()
                      ? SELECTED[props.mode]
                      : "hover:bg-slate-50 dark:hover:bg-slate-800/40",
                  )}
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
              );
            }}
          </VirtualList>
        </div>
      </div>
    </Show>
  );
}

function HeaderCell<T>(props: {
  column: Column<T>;
  sort: SortedRows<T> | undefined;
  accent: string;
}) {
  const active = () => props.sort?.state().id === props.column.id;
  const descending = () => props.sort?.state().dir === "desc";
  return (
    <Show
      when={props.sort && props.column.sort}
      fallback={
        <span
          role="columnheader"
          title={props.column.title}
          class={cn("truncate", props.column.align === "right" && "text-right")}
        >
          {props.column.label}
        </span>
      }
    >
      <button
        type="button"
        role="columnheader"
        title={props.column.title}
        aria-sort={active() ? (descending() ? "descending" : "ascending") : "none"}
        onClick={() => props.sort?.toggle(props.column)}
        class={cn(
          "group flex min-w-0 items-center gap-1 whitespace-nowrap transition-colors hover:text-slate-900 dark:hover:text-slate-100",
          props.column.align === "right" && "justify-end",
          active() && props.accent,
        )}
      >
        <span class="truncate">{props.column.label}</span>
        <Dynamic
          component={active() ? ArrowDown : ArrowUpDown}
          class={cn(
            "size-3 shrink-0",
            active()
              ? ["transition-transform", !descending() && "rotate-180"]
              : "hidden opacity-60 group-hover:block",
          )}
          aria-hidden="true"
        />
      </button>
    </Show>
  );
}

/** A value above a bar of its share, for the column a table is ranked by. */
export function BarCell(props: { value: string; detail?: string; share: number; mode: AppMode }) {
  return (
    <span class="flex flex-col gap-1.5">
      <span class="flex items-baseline justify-between gap-2">
        <span class="font-medium text-slate-900 dark:text-slate-100">{props.value}</span>
        <Show when={props.detail}>
          <span class="text-[11px] text-slate-500 dark:text-slate-400">{props.detail}</span>
        </Show>
      </span>
      <span class="block h-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
        <span
          class={cn("block h-full rounded-full", MODE_THEME[props.mode].bar)}
          style={{
            width: props.share > 0 ? `${Math.max(1, Math.min(100, props.share * 100))}%` : "0",
          }}
        />
      </span>
    </span>
  );
}
