import { onSettled, Show } from "solid-js";
import ClipboardPaste from "@lucide/solid/icons/clipboard-paste";
import FolderOpen from "@lucide/solid/icons/folder-open";
import type { AppMode } from "../../store/appModeStore";
import { analysisState } from "../../store/analysisStore";
import { mongoState } from "../../store/mongoStore";
import { nginxState } from "../../store/nginxStore";
import { cn } from "../../utils/cn";
import { FileSheets } from "./FileSheets";
import { MODE_THEME, type ModeTheme } from "./theme";
import { WelcomeScene } from "./WelcomeScene";
import { ghostButtonClass, solidButtonBase } from "./primitives";
import { cancelParse, chooseFiles, openPaste } from "../shell/actions";
import { anyLoaded, ModeTabs } from "../shell/Overlays";
import { Brand } from "../shell/Sidebar";

const STATE = { pm2: analysisState, mongo: mongoState, nginx: nginxState } as const;
/** An import can feed any log type, whichever page is showing. */
const parsing = () => analysisState.isParsing || mongoState.isParsing || nginxState.isParsing;

const TITLES = {
  pm2: "PM2 API logs",
  mongo: "MongoDB slow queries",
  nginx: "Nginx access logs",
} satisfies Record<AppMode, string>;

/** Nothing fades in at launch, so the first paint shows the whole page. */
let launched = false;

/** Idle and parsing share these boxes, so a load never moves the card. */
const DROP_AREA = "flex h-60 w-full flex-col items-center justify-center rounded-xl border";
const FOOTER = "flex h-12 items-center gap-1 px-1 pt-2";

/** A flat pill; it lifts when the drop area is hovered. */
const BROWSE =
  "mt-4 h-10 rounded-full px-6 text-sm duration-200 group-hover:-translate-y-px group-active:translate-y-0 group-active:scale-[0.98]";

/** Start page: app name and log type tabs above one centred upload card. */
export function Welcome(props: { mode: AppMode }) {
  const theme = () => MODE_THEME[props.mode];
  const progress = () => STATE[props.mode].progress;
  // Read once: the classes below are worked out again whenever the mode changes.
  const enter = launched ? "animate-rise" : "";
  onSettled(() => {
    launched = true;
  });
  return (
    <div class="@container flex min-h-full flex-col items-center justify-center overflow-clip px-4 pt-21 pb-[12vh]">
      <div class={cn("relative isolate w-full max-w-2xl", enter)}>
        <WelcomeScene mode={props.mode} still={parsing()} />
        <h1 class="sr-only">{TITLES[props.mode]}</h1>
        {/* Once a log is loaded the sidebar has them. */}
        <Show when={!anyLoaded()}>
          <div class="mb-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-4">
            <div class="flex items-center gap-2.5 pl-1">
              <Brand />
            </div>
            <ModeTabs
              testIds
              class="w-full bg-slate-200/60 text-[13px] sm:w-84 [&>button]:py-1.5"
            />
          </div>
        </Show>
        {/* Its shadow falls to the right, as the drawing's shadows do. */}
        <div class="rounded-2xl border border-slate-200 bg-white p-2 shadow-[0_1px_2px_rgb(15_23_42/0.05),28px_24px_48px_-28px_rgb(15_23_42/0.16)] dark:border-slate-800 dark:bg-slate-900 dark:shadow-[0_1px_2px_rgb(0_0_0/0.3),28px_24px_56px_-24px_rgb(0_0_0/0.6)]">
          <Show
            when={STATE[props.mode].isParsing}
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
                  <DropHint theme={theme()} />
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
              <div class="flex w-full max-w-sm animate-fade items-baseline justify-between text-[15px] font-semibold text-slate-900 dark:text-white">
                <span class="capitalize">{progress()?.stage ?? "Reading"}…</span>
                <span class="tabular-nums">{progress()?.percent ?? 0}%</span>
              </div>
              <div class="mt-3 h-1.5 w-full max-w-sm animate-fade overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                <div
                  class={cn(
                    "h-full rounded-full transition-[width] duration-150 ease-swift",
                    theme().dot,
                  )}
                  style={{ width: `${progress()?.percent ?? 0}%` }}
                />
              </div>
            </div>
            <div class={cn(FOOTER, "justify-center")}>
              <button
                type="button"
                onClick={() => cancelParse(props.mode)}
                class={ghostButtonClass}
              >
                Cancel
              </button>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}

function DropHint(props: { theme: ModeTheme }) {
  const enter = launched ? "animate-fade" : "";
  return (
    <span class={cn("flex flex-col items-center", enter)}>
      <FileSheets theme={props.theme} />
      <span class="mt-5 text-lg font-semibold tracking-tight text-slate-900 dark:text-white">
        Drop log files here
      </span>
      <span class={cn(solidButtonBase, props.theme.solid, BROWSE)}>Browse files</span>
    </span>
  );
}
