import { For, Show } from "solid-js";
import ClipboardPaste from "@lucide/solid/icons/clipboard-paste";
import FolderOpen from "@lucide/solid/icons/folder-open";
import ArrowUp from "@lucide/solid/icons/arrow-up";
import { appModeState, type AppMode } from "../../store/appModeStore";
import { analysisState } from "../../store/analysisStore";
import { mongoState } from "../../store/mongoStore";
import { nginxState } from "../../store/nginxStore";
import { cn } from "../../utils/cn";
import { MODE_THEME, type ModeTheme } from "./theme";
import { ghostButtonClass, solidButtonBase } from "./primitives";
import { cancelParse, chooseFiles, openPaste } from "../shell/actions";
import { anyLoaded, ModeTabs } from "../shell/Overlays";

const STATE = { pm2: analysisState, mongo: mongoState, nginx: nginxState } as const;

/** Idle and parsing share these boxes, so a load never moves the card. */
const DROP_AREA = "flex h-60 w-full flex-col items-center justify-center rounded-xl border";
const FOOTER = "flex h-12 items-center gap-1 px-1 pt-2";

/** A flat pill; it lifts when the drop area is hovered. */
const BROWSE =
  "mt-4 h-10 rounded-full px-6 text-sm transition duration-200 ease-out group-hover:-translate-y-px group-active:translate-y-0 group-active:scale-[0.98] motion-reduce:transition-none";

/** Start page: log type tabs above one centred upload card. */
export function Welcome(props: { mode: AppMode; title: string }) {
  const mode = props.mode;
  const theme = MODE_THEME[mode];
  const progress = () => STATE[mode].progress;
  return (
    <div class="flex min-h-full flex-col items-center justify-center px-4 pt-6 pb-[12vh]">
      <div class="w-full max-w-2xl">
        <h1 class="sr-only">{props.title}</h1>
        {/* Only the visible start page has them, so their test ids stay unique. */}
        <Show when={!anyLoaded() && appModeState.mode === mode}>
          <ModeTabs
            testIds
            class="mx-auto mb-4 max-w-sm bg-slate-200/60 text-[13px] [&>button]:py-1.5"
          />
        </Show>
        <div class="rounded-2xl border border-slate-200 bg-white p-2 shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <Show
            when={STATE[mode].isParsing}
            fallback={
              <>
                <button
                  type="button"
                  onClick={() => chooseFiles("replace")}
                  class={cn(
                    DROP_AREA,
                    "group border-dashed border-slate-300 bg-slate-50 transition-colors hover:border-slate-400 hover:bg-slate-100/70 dark:border-slate-700 dark:bg-slate-950/40 dark:hover:border-slate-600 dark:hover:bg-slate-950/70",
                  )}
                >
                  <FileSheets theme={theme} />
                  <span class="mt-5 text-lg font-semibold tracking-tight text-slate-900 dark:text-white">
                    Drop log files here
                  </span>
                  <span class={cn(solidButtonBase, theme.solid, BROWSE)}>Browse files</span>
                </button>
                <div class={FOOTER}>
                  <button
                    type="button"
                    onClick={() => chooseFiles("replace", true)}
                    class={ghostButtonClass}
                  >
                    <FolderOpen class="size-4" aria-hidden="true" />
                    Open folder
                  </button>
                  <button type="button" onClick={() => openPaste(true)} class={ghostButtonClass}>
                    <ClipboardPaste class="size-4" aria-hidden="true" />
                    Paste lines
                  </button>
                  <span class="ml-auto pr-2 font-mono-data text-xs text-slate-500 max-sm:hidden dark:text-slate-400">
                    .log .txt .zip .gz .rar .7z .tar
                  </span>
                </div>
              </>
            }
          >
            <div
              role="status"
              class={cn(
                DROP_AREA,
                "border-slate-200 bg-slate-50 px-6 dark:border-slate-800 dark:bg-slate-950/40",
              )}
            >
              <div class="flex w-full max-w-sm items-baseline justify-between text-[15px] font-semibold text-slate-900 dark:text-white">
                <span class="capitalize">{progress()?.stage ?? "Reading"}…</span>
                <span class="tabular-nums">{progress()?.percent ?? 0}%</span>
              </div>
              <div class="mt-3 h-1.5 w-full max-w-sm overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                <div
                  class={cn("h-full rounded-full transition-[width] duration-150", theme.dot)}
                  style={{ width: `${progress()?.percent ?? 0}%` }}
                />
              </div>
            </div>
            <div class={cn(FOOTER, "justify-center")}>
              <button type="button" onClick={() => cancelParse(mode)} class={ghostButtonClass}>
                Cancel
              </button>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}

const SHEET =
  "absolute top-0 left-1/2 flex h-20 w-16 -translate-x-1/2 flex-col gap-1.5 rounded-lg border border-slate-200 bg-white p-2 shadow-sm transition-transform duration-200 ease-out motion-reduce:transition-none dark:border-slate-700 dark:bg-slate-800";

/** Three log files fanned out, the front one in the mode's colour; they spread on hover. */
function FileSheets(props: { theme: ModeTheme }) {
  return (
    <span class="relative block h-[5.5rem] w-40" aria-hidden="true">
      <span
        class={cn(
          SHEET,
          "translate-y-1.5 -translate-x-[5.25rem] -rotate-12 group-hover:-translate-x-[5.75rem] group-hover:-rotate-[16deg]",
        )}
      >
        <SheetLines widths={[70, 100, 55, 85]} class="bg-slate-200 dark:bg-slate-600" />
      </span>
      <span
        class={cn(
          SHEET,
          "translate-x-5 translate-y-1.5 rotate-12 group-hover:translate-x-7 group-hover:rotate-[16deg]",
        )}
      >
        <SheetLines widths={[90, 60, 100, 45]} class="bg-slate-200 dark:bg-slate-600" />
      </span>
      <span class={cn(SHEET, "shadow-md group-hover:-translate-y-1")}>
        <SheetLines widths={[60, 100, 80, 40]} class={props.theme.bar} />
        <span
          class={cn(
            "absolute -bottom-2.5 left-1/2 flex size-7 -translate-x-1/2 items-center justify-center rounded-full ring-4 ring-slate-50 dark:ring-slate-950",
            props.theme.solid,
          )}
        >
          <ArrowUp class="size-4" stroke-width={2.5} />
        </span>
      </span>
    </span>
  );
}

function SheetLines(props: { widths: number[]; class: string }) {
  return (
    <For each={props.widths}>
      {(w) => <span class={cn("h-1 rounded-full", props.class)} style={{ width: `${w}%` }} />}
    </For>
  );
}
