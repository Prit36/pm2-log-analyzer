import { children, createEffect, For, onCleanup, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import ArrowLeft from "@lucide/solid/icons/arrow-left";
import ChevronDown from "@lucide/solid/icons/chevron-down";
import ChevronUp from "@lucide/solid/icons/chevron-up";
import Copy from "@lucide/solid/icons/copy";
import X from "@lucide/solid/icons/x";
import { formatNum } from "../../utils/format";
import { cn } from "../../utils/cn";
import { Meter } from "./primitives";

export const iconButtonClass =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 active:scale-[0.94] disabled:pointer-events-none disabled:opacity-35 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100";

export const inspectorCardClass =
  "shrink-0 rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900";

/** Where the open row sits in its table. */
export type InspectorPosition = {
  index: number;
  total: number;
  /** Opens the row before or after; undefined at the ends. */
  prev?: (() => void) | undefined;
  next?: (() => void) | undefined;
};

/**
 * Details of the selected row, docked to the right edge. Not modal, so the table keeps
 * working beside it.
 */
export function Inspector(props: {
  /** What a row is, such as "Endpoint". */
  noun: string;
  position?: InspectorPosition | undefined;
  /** The page shown, where a drawer has several; another one starts at the top. */
  page?: string;
  onBack?: (() => void) | undefined;
  onClose: () => void;
  title: JSX.Element;
  children: JSX.Element;
}) {
  const lower = () => props.noun.toLowerCase();
  let drawer: HTMLElement | undefined;
  // On the window, because focus stays on the clicked row. A drawer in a hidden mode keeps its
  // selection, and an open dropdown, or a dialog or menu on top (they have a scrim), closes first.
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !drawer?.checkVisibility()) return;
    if (e.target instanceof HTMLOptionElement || document.querySelector(".panel-scrim")) return;
    props.onClose();
  };
  window.addEventListener("keydown", onKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  let body: HTMLDivElement | undefined;
  createEffect(
    () => props.page,
    () => {
      if (body) body.scrollTop = 0;
    },
  );
  return (
    <aside
      ref={(el) => {
        drawer = el;
      }}
      aria-label={`Selected ${lower()}`}
      class="panel-drawer fixed inset-y-0 right-0 z-30 flex w-full flex-col border-l border-slate-200 bg-slate-50 shadow-xl shadow-slate-900/10 sm:w-[34rem] 2xl:w-[38rem] dark:border-slate-800 dark:bg-slate-950 dark:shadow-black/50"
    >
      <header class="border-b border-slate-200 bg-white px-4 pt-2.5 pb-3.5 dark:border-slate-800 dark:bg-slate-900">
        <div class="flex items-center gap-1">
          <Show when={props.onBack}>
            {(back) => (
              <button
                type="button"
                onClick={() => back()()}
                class="-ml-1.5 inline-flex h-7 animate-fade items-center gap-1 rounded-md px-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
              >
                <ArrowLeft class="size-3.5" aria-hidden="true" />
                Back
              </button>
            )}
          </Show>
          <span class="text-xs text-slate-500 tabular-nums dark:text-slate-400">
            <Show when={props.position} fallback={props.noun}>
              {(position) => (
                <>
                  {props.noun} {formatNum(position().index + 1)} of {formatNum(position().total)}
                </>
              )}
            </Show>
          </span>
          <div class="ml-auto flex items-center gap-0.5">
            <Show when={props.position}>
              {(position) => (
                <>
                  <button
                    type="button"
                    aria-label={`Previous ${lower()}`}
                    title={`Previous ${lower()}`}
                    disabled={!position().prev}
                    onClick={() => position().prev?.()}
                    class={iconButtonClass}
                  >
                    <ChevronUp class="size-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Next ${lower()}`}
                    title={`Next ${lower()}`}
                    disabled={!position().next}
                    onClick={() => position().next?.()}
                    class={iconButtonClass}
                  >
                    <ChevronDown class="size-4" aria-hidden="true" />
                  </button>
                  <span class="mx-1 h-4 w-px bg-slate-200 dark:bg-slate-700" aria-hidden="true" />
                </>
              )}
            </Show>
            <button
              type="button"
              aria-label={`Close ${lower()} details`}
              title="Close (Esc)"
              onClick={() => props.onClose()}
              class={iconButtonClass}
            >
              <X class="size-4" aria-hidden="true" />
            </button>
          </div>
        </div>
        <div class="mt-2">{props.title}</div>
      </header>
      <div
        ref={(el) => {
          body = el;
        }}
        class="flex flex-1 flex-col gap-3 overflow-y-auto p-3 sm:p-4"
      >
        {props.children}
      </div>
    </aside>
  );
}

export type InspectorStat = {
  label: string;
  value: string;
  sub?: string | undefined;
  rank?: { text: string; title: string } | null | undefined;
  tone?: string | undefined;
};

/** The drawer's headline numbers in one divided card. */
export function InspectorStats(props: { items: InspectorStat[] }) {
  return (
    <dl
      class={cn(
        "grid shrink-0 grid-cols-2 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 dark:border-slate-800 dark:bg-slate-800",
        props.items.length === 3
          ? "*:last:col-span-2 sm:grid-cols-3 sm:*:last:col-span-1"
          : "sm:grid-cols-4",
      )}
    >
      <For each={props.items} keyed={false}>
        {(tile) => (
          <div class="min-w-0 bg-white px-3 py-2.5 dark:bg-slate-900">
            <div class="flex items-center justify-between gap-2">
              <dt class="truncate text-[11px] font-medium text-slate-500 dark:text-slate-400">
                {tile().label}
              </dt>
              <Show when={tile().rank}>
                {(rank) => (
                  <span
                    title={rank().title}
                    class="shrink-0 text-[11px] text-slate-400 tabular-nums dark:text-slate-500"
                  >
                    {rank().text}
                  </span>
                )}
              </Show>
            </div>
            <dd
              class={cn(
                "mt-1 truncate font-mono-data text-lg font-semibold text-slate-900 tabular-nums dark:text-white",
                tile().tone,
              )}
            >
              {tile().value}
            </dd>
            <dd class="truncate text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
              {tile().sub}
            </dd>
          </div>
        )}
      </For>
    </dl>
  );
}

/** A titled card in the drawer. */
export function InspectorCard(props: {
  title: string;
  meta?: string | undefined;
  actions?: JSX.Element;
  children: JSX.Element;
  class?: string;
}) {
  const actions = children(() => props.actions);
  return (
    <section class={cn(inspectorCardClass, props.class)}>
      <header class="flex min-h-10 items-center gap-2.5 px-3.5 pt-2 pb-1">
        <h3 class="text-[13px] font-semibold text-slate-900 dark:text-slate-100">{props.title}</h3>
        <Show when={props.meta}>
          <span class="truncate text-xs text-slate-500 tabular-nums dark:text-slate-400">
            {props.meta}
          </span>
        </Show>
        <Show when={actions()}>
          <div class="ml-auto flex shrink-0 items-center gap-1">{actions()}</div>
        </Show>
      </header>
      {props.children}
    </section>
  );
}

/** Percentiles in one row; the highlighted one takes the mode's colour. */
export function PercentileStrip(props: {
  items: { label: string; value: string }[];
  highlight: string;
  highlightClass: { cell: string; value: string };
}) {
  return (
    <dl
      class={cn(
        "grid grid-cols-(--columns) border-t border-slate-100 dark:border-slate-800",
        props.items.length > 5 && "max-sm:grid-cols-4",
      )}
      style={{ "--columns": `repeat(${props.items.length}, minmax(0, 1fr))` }}
    >
      <For each={props.items} keyed={false}>
        {(p) => {
          const on = () => p().label === props.highlight;
          return (
            <div
              class={cn(
                "px-3 py-2 sm:text-center",
                props.items.length > 5 ? "sm:px-1" : "sm:px-2",
                on() && props.highlightClass.cell,
              )}
            >
              <dt class="font-mono-data text-[11px] text-slate-500 dark:text-slate-400">
                {p().label}
              </dt>
              <dd
                class={cn(
                  "font-mono-data tabular-nums",
                  props.items.length > 5 ? "text-xs" : "text-[13px]",
                  on()
                    ? cn("font-semibold", props.highlightClass.value)
                    : "text-slate-800 dark:text-slate-200",
                )}
              >
                {p().value}
              </dd>
            </div>
          );
        }}
      </For>
    </dl>
  );
}

export type BreakdownRow = {
  key: string;
  label: JSX.Element;
  title?: string | undefined;
  /** 0 to 1. */
  share: number;
  value: string;
  detail?: string | undefined;
  /** Instead of the list's own. */
  barClass?: string | undefined;
};

/** Ranked rows with a bar each; rows are buttons when they lead somewhere. */
export function BreakdownList(props: {
  rows: BreakdownRow[];
  barClass: string;
  onSelect?: ((key: string) => void) | undefined;
}) {
  return (
    <ul class="px-2 pb-2">
      <For each={props.rows} keyed={(row) => row.key}>
        {(row) => {
          const body = () => (
            <>
              <span class="flex items-baseline gap-3">
                <span class="flex min-w-0 flex-1 items-center gap-2 truncate text-[13px] text-slate-800 dark:text-slate-200">
                  {row().label}
                </span>
                <Show when={row().detail}>
                  <span class="shrink-0 text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                    {row().detail}
                  </span>
                </Show>
                <span class="w-16 shrink-0 text-right font-mono-data text-[12px] font-medium text-slate-900 tabular-nums dark:text-slate-100">
                  {row().value}
                </span>
              </span>
              <Meter value={row().share} class={row().barClass ?? props.barClass} />
            </>
          );
          return (
            <li>
              <Show
                when={props.onSelect}
                fallback={
                  <div title={row().title} class="flex flex-col gap-1.5 px-1.5 py-1.5">
                    {body()}
                  </div>
                }
              >
                {(select) => (
                  <button
                    type="button"
                    title={row().title}
                    onClick={() => select()(row().key)}
                    class="flex w-full flex-col gap-1.5 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/60"
                  >
                    {body()}
                  </button>
                )}
              </Show>
            </li>
          );
        }}
      </For>
    </ul>
  );
}

export function CopyButton(props: { label: string; onCopy: () => void }) {
  return (
    <button
      type="button"
      aria-label={props.label}
      title={props.label}
      onClick={(e) => {
        // Inside a table row, copying must not also open the row.
        e.stopPropagation();
        props.onCopy();
      }}
      class={iconButtonClass}
    >
      <Copy class="size-3.5" aria-hidden="true" />
    </button>
  );
}
