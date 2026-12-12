import { For, Show } from "solid-js";
import ClipboardPaste from "@lucide/solid/icons/clipboard-paste";
import FolderOpen from "@lucide/solid/icons/folder-open";
import UploadCloud from "@lucide/solid/icons/cloud-upload";
import type { AppMode } from "../../store/appModeStore";
import { analysisState } from "../../store/analysisStore";
import { mongoState } from "../../store/mongoStore";
import { nginxState } from "../../store/nginxStore";
import { cn } from "../../utils/cn";
import { MODE_THEME } from "./theme";
import { ghostButtonClass, Panel } from "./primitives";
import { cancelParse, chooseFiles, openPaste } from "../shell/actions";

/** Start page: one large drop target, one example line, and the panels a load fills. */
const STATE = { pm2: analysisState, mongo: mongoState, nginx: nginxState } as const;

export function Welcome(props: {
  mode: AppMode;
  title: string;
  formats: string;
  example: string;
  panels: [string, string];
}) {
  const mode = props.mode;
  const theme = MODE_THEME[mode];
  const progress = () => STATE[mode].progress;
  return (
    <div class="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-6 lg:px-8 lg:py-8">
      <div>
        <h1 class="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
          {props.title}
        </h1>
        <p class="mt-1 text-[13px] text-slate-500 dark:text-slate-400">{theme.tagline}</p>
      </div>

      <Show
        when={STATE[mode].isParsing}
        fallback={
          <div class="rounded-2xl border-2 border-dashed border-slate-300 bg-white transition-colors hover:border-slate-400 dark:border-slate-700 dark:bg-slate-900 dark:hover:border-slate-600">
            <button
              type="button"
              onClick={() => chooseFiles("replace")}
              class="group flex w-full flex-col items-center gap-3 rounded-t-2xl px-6 pt-10 pb-4 text-center"
            >
              <span
                class={cn(
                  "flex size-14 items-center justify-center rounded-2xl transition-transform group-hover:-translate-y-0.5",
                  theme.soft,
                )}
              >
                <UploadCloud class="size-7" aria-hidden="true" />
              </span>
              <span class="text-base font-semibold text-slate-900 dark:text-white">
                Drop log files anywhere, or <span class={theme.text}>browse</span>
              </span>
              <span class="max-w-lg text-[13px] text-slate-500 dark:text-slate-400">
                {props.formats}
              </span>
            </button>
            <div class="flex flex-wrap items-center justify-center gap-1 pb-4">
              <button
                type="button"
                onClick={() => chooseFiles("replace", true)}
                class={ghostButtonClass}
              >
                <FolderOpen class="size-4" aria-hidden="true" />
                Choose a folder
              </button>
              <button type="button" onClick={() => openPaste(true)} class={ghostButtonClass}>
                <ClipboardPaste class="size-4" aria-hidden="true" />
                Paste log lines
              </button>
            </div>
            <div class="border-t border-dashed border-slate-200 px-6 py-3 text-center dark:border-slate-800">
              <code class="font-mono-data text-xs break-all text-slate-500 dark:text-slate-400">
                {props.example}
              </code>
            </div>
          </div>
        }
      >
        <div
          role="status"
          class="flex min-h-64 flex-col items-center justify-center gap-4 rounded-2xl border border-slate-200 bg-white p-8 dark:border-slate-800 dark:bg-slate-900"
        >
          <span class="text-sm font-medium text-slate-700 capitalize dark:text-slate-200">
            {progress()?.stage ?? "Reading"}…
          </span>
          <div class="h-2 w-full max-w-md overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
            <div
              class={cn("h-full rounded-full transition-[width] duration-150", theme.dot)}
              style={{ width: `${progress()?.percent ?? 0}%` }}
            />
          </div>
          <span class="font-mono-data text-2xl font-semibold tabular-nums text-slate-900 dark:text-white">
            {progress()?.percent ?? 0}%
          </span>
          <button
            type="button"
            onClick={() => cancelParse(mode)}
            class="text-[13px] font-medium text-rose-600 hover:underline dark:text-rose-400"
          >
            Cancel
          </button>
        </div>
      </Show>

      <div class="grid gap-5 lg:grid-cols-5">
        <Panel title={props.panels[0]} class="lg:col-span-3">
          <SkeletonRows />
        </Panel>
        <Panel title={props.panels[1]} class="lg:col-span-2">
          <div class="flex h-[188px] items-end gap-1.5 px-4 pt-6 pb-4" aria-hidden="true">
            <For each={[30, 45, 38, 60, 52, 75, 64, 82, 70, 58, 44, 36]}>
              {(h) => (
                <span
                  class="flex-1 rounded-t bg-slate-100 dark:bg-slate-800/80"
                  style={{ height: `${h}%` }}
                />
              )}
            </For>
          </div>
        </Panel>
      </div>
    </div>
  );
}

function SkeletonRows() {
  return (
    <div class="divide-y divide-slate-100 dark:divide-slate-800" aria-hidden="true">
      <For each={[72, 58, 66, 44, 52]}>
        {(w) => (
          <div class="flex items-center gap-3 px-4 py-2.5">
            <span class="h-4 w-12 rounded bg-slate-100 dark:bg-slate-800" />
            <span class="h-3 rounded bg-slate-100 dark:bg-slate-800" style={{ width: `${w}%` }} />
            <span class="ml-auto h-3 w-10 rounded bg-slate-100 dark:bg-slate-800" />
          </div>
        )}
      </For>
    </div>
  );
}
