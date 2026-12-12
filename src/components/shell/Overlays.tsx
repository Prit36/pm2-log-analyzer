import { createSignal, For, onSettled, Show } from "solid-js";
import { Dynamic } from "@solidjs/web";
import FilePlus2 from "@lucide/solid/icons/file-plus-corner";
import MenuIcon from "@lucide/solid/icons/menu";
import RefreshCw from "@lucide/solid/icons/refresh-cw";
import X from "@lucide/solid/icons/x";
import { appModeState, appModeStore, type AppMode } from "../../store/appModeStore";
import { analysisState } from "../../store/analysisStore";
import { mongoState } from "../../store/mongoStore";
import { nginxState } from "../../store/nginxStore";
import { ARCHIVE_ACCEPT } from "../../utils/archiveFormats";
import { formatBytes } from "../../utils/format";
import { ariaBool } from "../../utils/aria";
import { cn } from "../../utils/cn";
import { MODE_THEME, MODES } from "../ui/theme";
import { buttonClass, inputClass, solidButtonBase } from "../ui/primitives";
import {
  bindFileInput,
  bindFolderInput,
  onFilesChosen,
  openPaste,
  PASTE_LIMIT_BYTES,
  submitPaste,
  uploadFiles,
  type UploadMode,
} from "./actions";

const { setMode } = appModeStore.getState();

const ACCEPT = {
  pm2:
    ".log,.log1,.log2,.log3,.log4,.log5,.log6,.log7,.log8,.log9,.log10,.txt,.out,.err,.1,.2,.3,.4,.5,.6,.7,.8,.9,text/plain," +
    ARCHIVE_ACCEPT,
  mongo: ".log*,.txt,.json,.1,.2,.3,.4,.5,.6,.7,.8,.9,text/plain," + ARCHIVE_ACCEPT,
  nginx: ".log,.txt,.out,.1,.2,.3,.4,.5,.6,.7,.8,.9,text/plain," + ARCHIVE_ACCEPT,
} satisfies Record<AppMode, string>;

const INPUT_IDS = {
  pm2: { file: "log-file-input", folder: "log-folder-input" },
  mongo: { file: "mongo-log-file-input", folder: "mongo-log-folder-input" },
  nginx: { file: "nginx-file-input", folder: "nginx-folder-input" },
} satisfies Record<AppMode, { file: string; folder: string }>;

const MODE_STATE = { pm2: analysisState, mongo: mongoState, nginx: nginxState } as const;

/** Hidden pickers for the current mode; test ids match the bench scripts. */
export function FileInputs() {
  const mode = () => appModeState.mode;
  return (
    <div class="hidden">
      <input
        ref={bindFileInput}
        type="file"
        multiple
        accept={ACCEPT[mode()]}
        data-testid={INPUT_IDS[mode()].file}
        onChange={onFilesChosen}
      />
      <input
        ref={bindFolderInput}
        type="file"
        multiple
        accept={ACCEPT[mode()]}
        data-testid={INPUT_IDS[mode()].folder}
        onChange={onFilesChosen}
      />
    </div>
  );
}

type Zone = { mode: UploadMode; title: string; detail: string; Icon: typeof FilePlus2 };

const LOADED_ZONES: Zone[] = [
  {
    mode: "append",
    title: "Add to current analysis",
    detail: "Merge with the logs already loaded",
    Icon: FilePlus2,
  },
  {
    mode: "replace",
    title: "Replace current analysis",
    detail: "Start over with only these files",
    Icon: RefreshCw,
  },
];
const EMPTY_ZONES: Zone[] = [
  {
    mode: "replace",
    title: "Drop to analyze",
    detail: "Logs, folders and archives. PM2, MongoDB and Nginx logs are detected automatically.",
    Icon: FilePlus2,
  },
];

/** Full-window drop target. With data loaded, the user picks add vs replace by where they drop. */
export function DropOverlay(props: { onDone: () => void }) {
  const [over, setOver] = createSignal<UploadMode | null>(null);
  const theme = () => MODE_THEME[appModeState.mode];
  const zones = () => (MODE_STATE[appModeState.mode].hasData ? LOADED_ZONES : EMPTY_ZONES);

  return (
    <div
      class="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/50 p-6 backdrop-blur-sm"
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={(e) => {
        if (e.relatedTarget === null) props.onDone();
      }}
      onDrop={(e) => {
        e.preventDefault();
        props.onDone();
      }}
    >
      <div class={cn("grid w-full max-w-3xl gap-4", zones().length > 1 && "sm:grid-cols-2")}>
        <For each={zones()}>
          {(z) => (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
                setOver(z.mode);
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const files = Array.from(e.dataTransfer?.files ?? []);
                props.onDone();
                void uploadFiles(files, z.mode);
              }}
              onDragLeave={() => setOver(null)}
              class={cn(
                "flex min-h-56 flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed bg-white/95 p-8 text-center transition-all dark:bg-slate-900/95",
                over() === z.mode
                  ? "scale-[1.02] border-current shadow-2xl " + theme().text
                  : "border-slate-300 dark:border-slate-600",
              )}
            >
              <span
                class={cn("flex size-12 items-center justify-center rounded-full", theme().soft)}
              >
                <z.Icon class="size-6" aria-hidden="true" />
              </span>
              <span class="text-base font-semibold text-slate-900 dark:text-white">{z.title}</span>
              <span class="max-w-xs text-[13px] text-slate-500 dark:text-slate-400">
                {z.detail}
              </span>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}

const PASTE_HINT = {
  pm2: "2026-07-24T00:00:10: GET /api/health 200 12.5 ms - 42",
  mongo:
    '{"t":{"$date":"2026-09-10T08:12:01Z"},"msg":"Slow query","attr":{"ns":"app.orders","durationMillis":742}}',
  nginx:
    '203.0.113.7 - - [13/Oct/2026:12:33:59 +0400] "GET /api/health HTTP/1.1" 200 42 "-" "curl/8.5" rt=0.012',
} satisfies Record<AppMode, string>;

export function PasteDialog() {
  return (
    <Show when={MODE_STATE[appModeState.mode].pasteOpen}>
      <PasteDialogBody />
    </Show>
  );
}

function PasteDialogBody() {
  const [text, setText] = createSignal("");
  const mode = () => appModeState.mode;
  const theme = () => MODE_THEME[mode()];
  const size = () => new Blob([text()]).size;
  let area: HTMLTextAreaElement | undefined;
  onSettled(() => area?.focus());

  return (
    <div
      class="fixed inset-0 z-[55] flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm"
      onKeyDown={(e) => {
        if (e.key === "Escape") openPaste(false);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="paste-title"
        class="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900"
      >
        <div class="flex items-center gap-3 border-b border-slate-100 px-5 py-4 dark:border-slate-800">
          <span class={cn("flex size-8 items-center justify-center rounded-lg", theme().soft)}>
            <Dynamic component={theme().Icon} class="size-4" aria-hidden="true" />
          </span>
          <div class="min-w-0">
            <h2 id="paste-title" class="text-[15px] font-semibold text-slate-900 dark:text-white">
              Paste {theme().label} log lines
            </h2>
            <p class="text-xs text-slate-500 dark:text-slate-400">
              Replaces the current {theme().short} analysis · up to {formatBytes(PASTE_LIMIT_BYTES)}{" "}
              · not saved anywhere
            </p>
          </div>
          <button
            type="button"
            onClick={() => openPaste(false)}
            aria-label="Close"
            class="ml-auto rounded-md p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X class="size-4" aria-hidden="true" />
          </button>
        </div>
        <div class="flex min-h-0 flex-1 flex-col gap-2 p-5">
          <textarea
            ref={(el) => {
              area = el;
            }}
            data-testid={mode() === "nginx" ? "nginx-paste" : undefined}
            value={text()}
            onInput={(e) => setText(e.currentTarget.value)}
            rows={12}
            placeholder={PASTE_HINT[mode()]}
            class={cn(
              inputClass,
              theme().ring,
              "h-auto min-h-60 w-full resize-y py-2 font-mono-data text-xs leading-relaxed",
            )}
          />
        </div>
        <div class="flex items-center gap-2 border-t border-slate-100 px-5 py-3 dark:border-slate-800">
          <span
            class={cn(
              "text-xs tabular-nums",
              size() > PASTE_LIMIT_BYTES ? "text-rose-600 dark:text-rose-400" : "text-slate-500",
            )}
          >
            {text() ? formatBytes(size()) : ""}
          </span>
          <button type="button" onClick={() => openPaste(false)} class={cn(buttonClass, "ml-auto")}>
            Cancel
          </button>
          <button
            type="button"
            data-testid={mode() === "nginx" ? "nginx-analyze-paste" : undefined}
            disabled={!text().trim()}
            onClick={() => {
              if (submitPaste(mode(), text())) setText("");
            }}
            class={cn(solidButtonBase, theme().solid)}
          >
            Analyze
          </button>
        </div>
      </div>
    </div>
  );
}

export function MobileBar(props: { onMenu: () => void }) {
  return (
    <div class="sticky top-0 z-30 flex h-12 shrink-0 items-center gap-2 border-b border-slate-200 bg-white/90 px-2 backdrop-blur lg:hidden dark:border-slate-800 dark:bg-slate-950/90">
      <button
        type="button"
        onClick={() => props.onMenu()}
        aria-label="Open menu"
        class="rounded-md p-2 text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
      >
        <MenuIcon class="size-5" aria-hidden="true" />
      </button>
      <div class="flex flex-1 justify-center gap-1 rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
        <For each={MODES}>
          {(m) => {
            const theme = MODE_THEME[m];
            const active = () => appModeState.mode === m;
            return (
              <button
                type="button"
                aria-pressed={ariaBool(active())}
                onClick={() => setMode(m)}
                class={cn(
                  "relative flex flex-1 items-center justify-center gap-1.5 rounded-md py-1 text-xs font-semibold",
                  active() ? theme.segActive : "text-slate-600 dark:text-slate-400",
                )}
              >
                <theme.Icon class="size-3.5" aria-hidden="true" />
                {theme.short}
                <Show when={MODE_STATE[m].hasData && !active()}>
                  <span class={cn("size-1.5 rounded-full", theme.dot)} aria-hidden="true" />
                </Show>
              </button>
            );
          }}
        </For>
      </div>
    </div>
  );
}

export function Toast() {
  const toast = () => {
    const mode = appModeState.mode;
    const pm2 = analysisState.toast;
    const mongo = mongoState.toast;
    return mode === "nginx" ? nginxState.toast : mode === "mongo" ? (mongo ?? pm2) : (pm2 ?? mongo);
  };
  return (
    <Show when={toast()}>
      <div
        role="status"
        data-testid="toast"
        class="fixed inset-x-4 bottom-4 z-[70] rounded-lg bg-slate-900 px-4 py-2.5 text-[13px] font-medium text-white shadow-xl sm:inset-x-auto sm:right-5 sm:bottom-5 sm:max-w-sm dark:bg-white dark:text-slate-900"
      >
        {toast()}
      </div>
    </Show>
  );
}
