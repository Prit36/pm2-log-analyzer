import { For, Show } from "solid-js";
import { formatNum } from "../../preferences/numbers";
import { cn } from "../../utils/cn";
import { AlertTriangle, ChevronDown } from "./icons";

/** What a parser could not read, with some of those lines behind a click. */
export function UnreadLines(props: {
  /** Such as "12 lines skipped". */
  title: string;
  count: number;
  samples: string[];
  /** How many lines there are; named next to the title if it is given. */
  total?: number;
  /** For more than a few odd lines. */
  isWarning?: boolean;
}) {
  return (
    <details
      class={cn(
        "disclosure group rounded-xl border",
        props.isWarning
          ? "border-amber-200 bg-amber-50/60 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-300"
          : "border-slate-200 bg-white text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300",
      )}
    >
      <summary
        class={cn(
          "flex cursor-pointer list-none items-center gap-2 rounded-xl px-3.5 py-2.5 text-[13px] font-medium [&::-webkit-details-marker]:hidden",
          !props.isWarning && "transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/50",
        )}
      >
        <Show when={props.isWarning}>
          <AlertTriangle class="size-3.5 shrink-0" aria-hidden="true" />
        </Show>
        {props.title}
        <Show when={props.total}>
          {(total) => (
            <span class="font-normal text-slate-500 tabular-nums dark:text-slate-400">
              of {formatNum(total())}
            </span>
          )}
        </Show>
        <Show when={props.samples.length > 0}>
          <ChevronDown
            class="ml-auto size-4 shrink-0 text-slate-400 transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        </Show>
      </summary>
      <Show when={props.samples.length > 0}>
        <div class="border-t border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
          <ul class="max-h-48 space-y-1 overflow-auto font-mono-data text-[11px] text-slate-600 dark:text-slate-400">
            <For each={props.samples}>
              {(line) => (
                <li class="truncate" title={line}>
                  {line}
                </li>
              )}
            </For>
          </ul>
          <Show when={props.count > props.samples.length}>
            <p class="mt-2 text-xs text-slate-500 dark:text-slate-400">
              Showing {props.samples.length} of {formatNum(props.count)} samples
            </p>
          </Show>
        </div>
      </Show>
    </details>
  );
}
