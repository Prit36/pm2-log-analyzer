import { children, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { ariaBool } from "../../utils/aria";
import { cn } from "../../utils/cn";

export const inputClass =
  "h-8 rounded-md border border-slate-200 bg-white px-2.5 text-[13px] text-slate-900 placeholder:text-slate-400 outline-none focus:ring-2 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500";

export const buttonClass =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 text-[13px] font-medium text-slate-700 hover:bg-slate-50 disabled:pointer-events-none disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800";

export const ghostButtonClass =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:pointer-events-none disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white";

export const solidButtonBase =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-md px-3 text-[13px] font-semibold disabled:pointer-events-none disabled:opacity-40";

export const labelClass =
  "text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400";

/** A titled surface. Header is optional; actions sit on the right of the title. */
export function Panel(props: {
  id?: string;
  title?: JSX.Element;
  meta?: JSX.Element;
  actions?: JSX.Element;
  children: JSX.Element;
  class?: string;
  bodyClass?: string;
}) {
  // Resolve once: reading a JSX prop twice would build its DOM twice.
  const title = children(() => props.title);
  const meta = children(() => props.meta);
  const actions = children(() => props.actions);
  return (
    <section
      id={props.id}
      class={cn(
        "scroll-mt-20 rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900",
        props.class,
      )}
    >
      <Show when={title() || actions()}>
        <header class="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
          <div class="flex min-w-0 items-baseline gap-2">
            <Show when={title()}>
              <h2 class="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                {title()}
              </h2>
            </Show>
            <Show when={meta()}>
              <span class="shrink-0 text-xs text-slate-500 tabular-nums dark:text-slate-400">
                {meta()}
              </span>
            </Show>
          </div>
          <Show when={actions()}>
            <div class="ml-auto flex flex-wrap items-center gap-2">{actions()}</div>
          </Show>
        </header>
      </Show>
      <div class={props.bodyClass}>{props.children}</div>
    </section>
  );
}

export function Field(props: { label: string; children: JSX.Element; class?: string }) {
  return (
    <label class={cn("flex flex-col gap-1", props.class)}>
      <span class={labelClass}>{props.label}</span>
      {props.children}
    </label>
  );
}

export type SegmentOption<T extends string> = {
  value: T;
  label: JSX.Element;
  title?: string;
  testId?: string;
};

export function Segmented<T extends string>(props: {
  label: string;
  options: SegmentOption<T>[];
  value: T;
  onChange: (value: T) => void;
  activeClass: string;
  testId?: string;
  size?: "sm" | "md";
}) {
  return (
    <div
      role="group"
      aria-label={props.label}
      data-testid={props.testId}
      class="inline-flex max-w-full shrink-0 flex-wrap rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800/80"
    >
      <For each={props.options}>
        {(option) => (
          <button
            type="button"
            title={option.title}
            data-testid={option.testId}
            aria-pressed={ariaBool(props.value === option.value)}
            onClick={() => props.onChange(option.value)}
            class={cn(
              "shrink-0 whitespace-nowrap rounded-md font-medium text-slate-600 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100",
              props.size === "sm" ? "px-2 py-0.5 text-xs" : "px-2.5 py-1 text-[13px]",
              props.value === option.value && props.activeClass,
            )}
          >
            {option.label}
          </button>
        )}
      </For>
    </div>
  );
}

/** Dropdown built on <details>; closes when focus leaves it or an item is chosen. */
export function Menu(props: {
  label: JSX.Element;
  children: JSX.Element;
  align?: "left" | "right";
  class?: string;
  summaryClass?: string;
}) {
  return (
    <details
      class={cn("relative", props.class)}
      onFocusOut={(e) => {
        const next = e.relatedTarget;
        if (!(next instanceof Node) || !e.currentTarget.contains(next))
          e.currentTarget.removeAttribute("open");
      }}
      onClick={(e) => {
        if (e.target instanceof HTMLElement && e.target.closest("[data-menu-item]"))
          e.currentTarget.removeAttribute("open");
      }}
    >
      <summary
        class={cn(
          props.summaryClass ?? buttonClass,
          "cursor-pointer list-none [&::-webkit-details-marker]:hidden",
        )}
      >
        {props.label}
      </summary>
      <div
        class={cn(
          "absolute top-full z-40 mt-1 min-w-48 rounded-lg border border-slate-200 bg-white p-1 shadow-xl shadow-slate-900/10 dark:border-slate-700 dark:bg-slate-900",
          props.align === "left" ? "left-0" : "right-0",
        )}
      >
        {props.children}
      </div>
    </details>
  );
}

export function MenuItem(props: {
  children: JSX.Element;
  onClick: () => void;
  disabled?: boolean;
  tone?: "danger";
}) {
  return (
    <button
      type="button"
      data-menu-item
      disabled={props.disabled}
      onClick={() => props.onClick()}
      class={cn(
        "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] disabled:opacity-40",
        props.tone === "danger"
          ? "text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40"
          : "text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800",
      )}
    >
      {props.children}
    </button>
  );
}

/** Tiny trend line; values are drawn left to right, scaled to their own max. */
export function Sparkline(props: {
  values: number[];
  class?: string;
  strokeClass: string;
  fillClass: string;
}) {
  const points = () => {
    const values = props.values;
    if (values.length < 2) return null;
    let max = 1;
    for (const v of values) if (v > max) max = v;
    const step = 100 / (values.length - 1);
    return values
      .map((v, i) => `${(i * step).toFixed(2)},${(28 - (v / max) * 26 - 1).toFixed(2)}`)
      .join(" ");
  };
  return (
    <Show when={points()}>
      {(line) => (
        <svg
          viewBox="0 0 100 28"
          preserveAspectRatio="none"
          class={cn("h-7 w-full", props.class)}
          aria-hidden="true"
        >
          <polygon points={`0,28 ${line()} 100,28`} class={props.fillClass} />
          <polyline
            points={line()}
            fill="none"
            stroke-width="1.5"
            vector-effect="non-scaling-stroke"
            class={props.strokeClass}
          />
        </svg>
      )}
    </Show>
  );
}

/** A horizontal meter, 0..1. */
export function Meter(props: { value: number; class: string }) {
  return (
    <span class="block h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
      <span
        class={cn("block h-full rounded-full", props.class)}
        style={{ width: `${Math.max(2, Math.min(100, props.value * 100))}%` }}
      />
    </span>
  );
}

export function EmptyNote(props: { children: JSX.Element }) {
  return (
    <p class="px-4 py-12 text-center text-[13px] text-slate-500 dark:text-slate-400">
      {props.children}
    </p>
  );
}
