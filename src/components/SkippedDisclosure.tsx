import { For, Show } from "solid-js";
import ChevronDown from "@lucide/solid/icons/chevron-down";
import { EMPTY_SAMPLES, analysisState } from "../store/analysisStore";
import { formatNum } from "../utils/format";

export function SkippedDisclosure() {
  const unmatchedCount = () =>
    analysisState.hasData ? (analysisState.result?.unmatchedCount ?? 0) : 0;
  const sample = () => analysisState.result?.unmatchedSample ?? EMPTY_SAMPLES;

  return (
    <Show when={unmatchedCount() > 0}>
      <details class="disclosure group rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <summary class="flex cursor-pointer list-none items-center justify-between rounded-xl px-3.5 py-2.5 text-[13px] font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800/50 [&::-webkit-details-marker]:hidden">
          {formatNum(unmatchedCount())} lines skipped
          <ChevronDown
            class="size-4 text-slate-400 transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>
        <div class="border-t border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
          <ul class="max-h-48 space-y-1 overflow-auto font-mono-data text-[11px] text-slate-600 dark:text-slate-400">
            <For each={sample()}>
              {(line) => (
                <li class="truncate" title={line}>
                  {line}
                </li>
              )}
            </For>
          </ul>
          <Show when={unmatchedCount() > sample().length}>
            <p class="mt-2 text-xs text-slate-500 dark:text-slate-400">
              Showing {sample().length} of {formatNum(unmatchedCount())} samples
            </p>
          </Show>
        </div>
      </details>
    </Show>
  );
}
