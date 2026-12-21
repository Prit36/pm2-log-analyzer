import { children, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import Search from "@lucide/solid/icons/search";
import X from "@lucide/solid/icons/x";
import { ariaBool } from "../../utils/aria";
import { cn } from "../../utils/cn";
import { TAB_PILL } from "./theme";

export const inputClass =
  "h-8 rounded-lg border border-slate-200 bg-white px-2.5 text-[13px] text-slate-900 placeholder:text-slate-400 outline-none transition focus:ring-2 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500";

export const buttonClass =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-[13px] font-medium text-slate-700 transition hover:bg-slate-50 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800";

export const ghostButtonClass =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white";

export const solidButtonBase =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold transition active:scale-[0.97] disabled:pointer-events-none disabled:opacity-40";

export const labelClass = "text-xs font-medium text-slate-600 dark:text-slate-300";

/** Dims the page behind dialogs and the drop target. */
export const SCRIM =
  "fixed inset-0 flex items-center justify-center bg-slate-950/30 p-4 backdrop-blur-[2px] dark:bg-slate-950/60";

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
          <div class="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <Show when={title()}>
              <h2 class="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                {title()}
              </h2>
            </Show>
            <Show when={meta()}>
              <span class="text-xs text-slate-500 tabular-nums dark:text-slate-400">{meta()}</span>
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
    <label class={cn("flex flex-col gap-1.5", props.class)}>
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
      class={cn(
        "inline-flex max-w-full shrink-0 flex-wrap rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800/80",
        TAB_PILL,
      )}
    >
      <For each={props.options} keyed={(option) => option.value}>
        {(option) => (
          <button
            type="button"
            title={option().title}
            data-testid={option().testId}
            aria-pressed={ariaBool(props.value === option().value)}
            onClick={() => props.onChange(option().value)}
            class={cn(
              "shrink-0 whitespace-nowrap rounded-md font-medium text-slate-600 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100",
              props.size === "sm" ? "px-2 py-0.5 text-xs" : "px-2.5 py-1 text-[13px]",
              props.value === option().value && props.activeClass,
            )}
          >
            {option().label}
          </button>
        )}
      </For>
    </div>
  );
}

/** A search box with its icon and a clear button; "/" focuses the one marked as the shortcut. */
export function SearchInput(props: {
  label: string;
  value: string;
  onInput: (value: string) => void;
  ring: string;
  placeholder?: string;
  shortcut?: boolean;
  testId?: string;
  class?: string;
}) {
  return (
    <div class={cn("relative", props.class)}>
      <Search
        class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-slate-400"
        aria-hidden="true"
      />
      <input
        type="text"
        data-filter-search={props.shortcut ? "" : undefined}
        data-testid={props.testId}
        aria-label={props.label}
        value={props.value}
        onInput={(e) => props.onInput(e.currentTarget.value)}
        placeholder={props.placeholder ?? props.label}
        class={cn(inputClass, props.ring, "w-full px-8")}
      />
      <Show when={!props.value && props.shortcut}>
        <kbd class="pointer-events-none absolute top-1/2 right-2 hidden -translate-y-1/2 rounded-md border border-slate-200 px-1.5 font-mono-data text-[10px] text-slate-400 sm:block dark:border-slate-700">
          /
        </kbd>
      </Show>
      <Show when={props.value}>
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => props.onInput("")}
          class="absolute top-1/2 right-1.5 -translate-y-1/2 animate-fade rounded-md p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
        >
          <X class="size-3.5" aria-hidden="true" />
        </button>
      </Show>
    </div>
  );
}

/** Minimum duration filter: "≥ 250 ms" in one box. Zero means no minimum. */
export function MinMsField(props: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  testId?: string;
  class?: string;
}) {
  return (
    <label
      class={cn(
        "relative flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-500 transition focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-500/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-400",
        props.class,
      )}
    >
      <span class="sr-only">{props.label}</span>≥
      <input
        data-testid={props.testId}
        type="number"
        min={0}
        step={50}
        value={props.value || ""}
        placeholder="0"
        onInput={(e) => props.onChange(Math.max(0, Number(e.currentTarget.value) || 0))}
        class="w-14 bg-transparent text-[13px] text-slate-900 tabular-nums outline-none placeholder:text-slate-400 dark:text-slate-100 dark:placeholder:text-slate-500"
      />
      ms
    </label>
  );
}

export type Stat = {
  label: string;
  value: string;
  detail?: string | undefined;
  tone?: string | undefined;
};

/** Headline numbers in one divided card. */
export function StatGrid(props: { items: Stat[]; class?: string }) {
  return (
    <dl
      class={cn(
        "grid shrink-0 grid-cols-2 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 sm:grid-cols-4 dark:border-slate-800 dark:bg-slate-800",
        props.class,
      )}
    >
      <For each={props.items} keyed={false}>
        {(item) => (
          <div class="min-w-0 bg-white px-3.5 py-2.5 dark:bg-slate-900">
            <dt class="truncate text-xs font-medium text-slate-500 dark:text-slate-400">
              {item().label}
            </dt>
            <dd class="mt-1 flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span
                class={cn(
                  "truncate font-mono-data text-lg font-semibold text-slate-900 dark:text-slate-100",
                  item().tone,
                )}
                title={item().value}
              >
                {item().value}
              </span>
              <Show when={item().detail}>
                <span class="text-xs text-slate-500 tabular-nums dark:text-slate-400">
                  {item().detail}
                </span>
              </Show>
            </dd>
          </div>
        )}
      </For>
    </dl>
  );
}

/** One label/value line of a details list; put several in a <dl>. */
export function DetailRow(props: { label: string; children: JSX.Element }) {
  return (
    <div class="flex min-w-0 items-baseline justify-between gap-4 border-b border-slate-100 py-2 text-[13px] dark:border-slate-800">
      <dt class="shrink-0 text-slate-500 dark:text-slate-400">{props.label}</dt>
      <dd class="min-w-0 truncate text-right font-medium text-slate-900 tabular-nums dark:text-slate-100">
        {props.children}
      </dd>
    </div>
  );
}

/** Centred modal card: title and close button on top; Escape or a click outside closes it. */
export function Dialog(props: {
  label: string;
  title: JSX.Element;
  onClose: () => void;
  children: JSX.Element;
  class?: string;
  /** For dialogs holding typed text, which a stray click must not discard. */
  keepOnOutsideClick?: boolean;
}) {
  let card: HTMLDivElement | undefined;
  onSettled(() => {
    if (!card?.contains(document.activeElement)) card?.focus();
  });
  return (
    <div
      class={cn(SCRIM, "z-50 panel-scrim")}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && !props.keepOnOutsideClick) props.onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") props.onClose();
      }}
    >
      <div
        ref={(el) => {
          card = el;
        }}
        tabindex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={props.label}
        class={cn(
          "flex max-h-[88vh] w-full max-w-2xl panel-dialog flex-col rounded-2xl border border-slate-200 bg-white shadow-xl shadow-slate-900/10 outline-none dark:border-slate-800 dark:bg-slate-900",
          props.class,
        )}
      >
        <header class="flex shrink-0 items-center gap-2 py-3 pr-3 pl-4">
          {props.title}
          <button
            type="button"
            onClick={() => props.onClose()}
            aria-label="Close"
            class="ml-auto shrink-0 rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <X class="size-4" aria-hidden="true" />
          </button>
        </header>
        {props.children}
      </div>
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
      class={cn("menu relative", props.class)}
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
          "absolute top-full z-40 mt-1.5 min-w-52 rounded-xl border border-slate-200 bg-white p-1.5 shadow-lg shadow-slate-900/8 dark:border-slate-700 dark:bg-slate-900",
          props.align === "left" ? "left-0 origin-top-left" : "right-0 origin-top-right",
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
        "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors disabled:pointer-events-none disabled:opacity-40",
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
    <p class="animate-fade px-4 py-12 text-center text-[13px] text-slate-500 dark:text-slate-400">
      {props.children}
    </p>
  );
}
