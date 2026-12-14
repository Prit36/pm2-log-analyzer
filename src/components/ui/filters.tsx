/** The pieces the MongoDB and Nginx filter bars are built from. */
import { For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import RotateCcw from "@lucide/solid/icons/rotate-ccw";
import X from "@lucide/solid/icons/x";
import type { AppMode } from "../../store/appModeStore";
import { ariaBool } from "../../utils/aria";
import { cn } from "../../utils/cn";
import { formatNum } from "../../utils/format";
import { ghostButtonClass, inputClass } from "./primitives";
import { MODE_THEME } from "./theme";

type ViewInfo = { label: string; count: () => number | undefined };

/** A mode's views as tabs, where the sidebar is hidden. */
export function ViewTabs<T extends string>(props: {
  mode: AppMode;
  label: string;
  views: readonly T[];
  info: Record<T, ViewInfo>;
  active: T;
  onSelect: (view: T) => void;
}) {
  return (
    <nav
      aria-label={props.label}
      class={cn(
        "-mx-3 flex gap-1 overflow-x-auto border-b border-slate-200 px-2 [scrollbar-width:none] slide-highlight before:top-auto before:h-0.5 lg:hidden dark:border-slate-800",
        MODE_THEME[props.mode].tabLine,
      )}
    >
      <For each={props.views}>
        {(view) => {
          const active = () => props.active === view;
          const count = () => props.info[view].count();
          return (
            <button
              type="button"
              data-testid={`${props.mode}-view-${view}`}
              aria-current={active() ? "page" : undefined}
              onClick={() => props.onSelect(view)}
              class={cn(
                "flex shrink-0 items-center gap-1.5 px-2.5 py-2.5 text-[13px] font-medium transition-colors",
                active()
                  ? MODE_THEME[props.mode].segActive
                  : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200",
              )}
            >
              {props.info[view].label}
              <Show when={count() != null}>
                <span class="text-xs text-slate-400 tabular-nums">{formatNum(count() ?? 0)}</span>
              </Show>
            </button>
          );
        }}
      </For>
    </nav>
  );
}

/** The sticky bar: selects on the first row, chips on the second. */
export const filterBarClass =
  "z-20 -mx-3 flex flex-col gap-2 border-b border-slate-200 bg-slate-50/90 px-3 pt-1 pb-2.5 backdrop-blur md:sticky md:top-0 md:pt-2.5 lg:-mx-6 lg:px-6 dark:border-slate-800 dark:bg-slate-950/85";

const CHIP_ACTIVE = {
  pm2: {
    chip: "border-blue-600 bg-blue-50 text-blue-800 dark:border-blue-500 dark:bg-blue-950/60 dark:text-blue-200",
    count: "text-blue-700 dark:text-blue-300",
    select: "border-blue-500 text-blue-800 dark:border-blue-500 dark:text-blue-200",
  },
  mongo: {
    chip: "border-emerald-600 bg-emerald-50 text-emerald-800 dark:border-emerald-500 dark:bg-emerald-950/60 dark:text-emerald-200",
    count: "text-emerald-700 dark:text-emerald-300",
    select: "border-emerald-500 text-emerald-800 dark:border-emerald-500 dark:text-emerald-200",
  },
  nginx: {
    chip: "border-violet-600 bg-violet-50 text-violet-800 dark:border-violet-500 dark:bg-violet-950/60 dark:text-violet-200",
    count: "text-violet-700 dark:text-violet-300",
    select: "border-violet-500 text-violet-800 dark:border-violet-500 dark:text-violet-200",
  },
} satisfies Record<AppMode, { chip: string; count: string; select: string }>;

/** A filter as a toggle with the number of rows it would leave. */
export function ToggleChip(props: {
  mode: AppMode;
  label: string;
  count: number;
  active: boolean;
  onClick: () => void;
  testId?: string;
}) {
  return (
    <button
      type="button"
      data-testid={props.testId}
      aria-label={props.label}
      aria-pressed={ariaBool(props.active)}
      onClick={() => props.onClick()}
      class={cn(
        "inline-flex h-7 items-center gap-1 rounded-full border px-2 text-xs font-medium transition active:scale-[0.97]",
        props.active
          ? CHIP_ACTIVE[props.mode].chip
          : "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-slate-600 dark:hover:text-white",
      )}
    >
      {props.label}
      <span
        class={cn(
          "tabular-nums",
          props.active ? CHIP_ACTIVE[props.mode].count : "text-slate-500 dark:text-slate-400",
        )}
      >
        {formatNum(props.count)}
      </span>
    </button>
  );
}

/** A filter that was picked from a row or a drawer, and can only be taken away here. */
export function PickedChip(props: { label: string; onRemove: () => void }) {
  return (
    <button
      type="button"
      aria-label={`Remove filter ${props.label}`}
      title={props.label}
      onClick={() => props.onRemove()}
      class="inline-flex h-7 max-w-72 min-w-0 animate-pop items-center gap-1.5 rounded-full bg-slate-900 px-2.5 text-xs font-medium text-white transition-colors hover:bg-slate-700 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-200"
    >
      <span class="truncate">{props.label}</span>
      <X class="size-3 shrink-0" aria-hidden="true" />
    </button>
  );
}

export function ResetButton(props: { active: number; onClick: () => void; testId: string }) {
  return (
    <Show when={props.active > 0}>
      <button
        type="button"
        data-testid={props.testId}
        onClick={() => props.onClick()}
        class={cn(ghostButtonClass, "ml-auto h-7 animate-fade text-xs")}
      >
        <RotateCcw class="size-3.5" aria-hidden="true" />
        Reset {props.active > 1 ? `${props.active} filters` : "filter"}
      </button>
    </Show>
  );
}

/** A filter bar select; `idle` is the value that filters nothing. */
export function FilterSelect(props: {
  mode: AppMode;
  label: string;
  value: string;
  idle: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
  testId?: string;
}): JSX.Element {
  return (
    <select
      aria-label={props.label}
      data-testid={props.testId}
      value={props.value}
      onChange={(e) => props.onChange(e.currentTarget.value)}
      class={cn(
        inputClass,
        MODE_THEME[props.mode].ring,
        "max-w-52 max-sm:max-w-none max-sm:basis-[calc(50%-0.25rem)]",
        props.value !== props.idle && CHIP_ACTIVE[props.mode].select,
      )}
    >
      <For each={props.options} keyed={(option) => option.value}>
        {(option) => <option value={option().value}>{option().label}</option>}
      </For>
    </select>
  );
}
