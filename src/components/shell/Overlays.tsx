import { createSignal, For, onSettled, Show } from "solid-js";
import { Dynamic } from "@solidjs/web";
import FilePlus2 from "@lucide/solid/icons/file-plus-corner";
import MenuIcon from "@lucide/solid/icons/menu";
import RefreshCw from "@lucide/solid/icons/refresh-cw";
import { appModeState, appModeStore, type AppMode } from "../../store/appModeStore";
import { analysisState } from "../../store/analysisStore";
import { mongoState } from "../../store/mongoStore";
import { nginxState } from "../../store/nginxStore";
import { ARCHIVE_ACCEPT } from "../../utils/archiveFormats";
import { formatBytes } from "../../utils/format";
import { ariaBool } from "../../utils/aria";
import { cn } from "../../utils/cn";
import { MODE_THEME, MODES, TAB_PILL } from "../ui/theme";
import { Dialog, inputClass, SCRIM, solidButtonBase } from "../ui/primitives";
import { FileSheets } from "../ui/FileSheets";
import { Presence } from "../ui/Presence";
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

type Zone = { mode: UploadMode; title: string; Icon: typeof FilePlus2 };

const LOADED_ZONES: Zone[] = [
  {
    mode: "append",
    title: "Add to current analysis",
    Icon: FilePlus2,
  },
  {
    mode: "replace",
    title: "Replace current analysis",
    Icon: RefreshCw,
  },
];
const EMPTY_ZONES: Zone[] = [
  {
    mode: "replace",
    title: "Drop to analyze",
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
      class={cn(SCRIM, "z-[60] panel-scrim")}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={(e) => {
        if (e.relatedTarget === null) props.onDone();
      }}
      onDrop={(e) => {
        e.preventDefault();
        props.onDone();
      }}
    >
      <div
        class={cn(
          "panel-dialog grid w-full max-w-2xl gap-3",
          zones().length > 1 && "sm:grid-cols-2",
        )}
      >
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
              onDragLeave={(e) => {
                const next = e.relatedTarget;
                if (!(next instanceof Node) || !e.currentTarget.contains(next)) setOver(null);
              }}
              class="rounded-2xl border border-slate-200 bg-white p-2 shadow-xl shadow-slate-900/10 dark:border-slate-800 dark:bg-slate-900"
            >
              <div
                class={cn(
                  "flex h-60 flex-col items-center justify-center rounded-xl border border-dashed text-slate-900 transition-colors dark:text-white",
                  over() === z.mode
                    ? cn("border-current", theme().soft)
                    : "border-slate-300 bg-slate-50 dark:border-slate-700 dark:bg-slate-950/40",
                )}
              >
                <Show when={zones().length > 1} fallback={<FileSheets theme={theme()} />}>
                  <span
                    class={cn(
                      "flex size-12 items-center justify-center rounded-xl transition-colors",
                      over() === z.mode ? theme().solid : theme().soft,
                    )}
                  >
                    <z.Icon class="size-6" aria-hidden="true" />
                  </span>
                </Show>
                <span class="mt-4 text-lg font-semibold tracking-tight">{z.title}</span>
              </div>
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
    <Presence when={MODE_STATE[appModeState.mode].pasteOpen}>{() => <PasteDialogBody />}</Presence>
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
    <Dialog
      label={`Paste ${theme().short} log lines`}
      keepOnOutsideClick
      onClose={() => openPaste(false)}
      title={
        <>
          <span class={cn("flex size-8 items-center justify-center rounded-lg", theme().soft)}>
            <Dynamic component={theme().Icon} class="size-4" aria-hidden="true" />
          </span>
          <h2 class="text-[15px] font-semibold text-slate-900 dark:text-white">
            Paste {theme().short} log lines
          </h2>
        </>
      }
    >
      <textarea
        ref={(el) => {
          area = el;
        }}
        data-testid={mode() === "nginx" ? "nginx-paste" : undefined}
        aria-label="Log lines"
        value={text()}
        onInput={(e) => setText(e.currentTarget.value)}
        placeholder={PASTE_HINT[mode()]}
        class={cn(
          inputClass,
          theme().ring,
          "mx-3 h-72 shrink resize-none rounded-xl bg-slate-50 p-3 font-mono-data text-xs leading-relaxed dark:bg-slate-950/60",
        )}
      />
      <footer class="flex shrink-0 items-center justify-between gap-2 p-3">
        <span
          class={cn(
            "pl-1 text-xs tabular-nums",
            size() > PASTE_LIMIT_BYTES
              ? "text-rose-600 dark:text-rose-400"
              : "text-slate-500 dark:text-slate-400",
          )}
        >
          {text() ? formatBytes(size()) : ""}
        </span>
        <button
          type="button"
          data-testid={mode() === "nginx" ? "nginx-analyze-paste" : undefined}
          disabled={!text().trim()}
          onClick={() => submitPaste(mode(), text())}
          class={cn(solidButtonBase, theme().solid, "h-9 rounded-full px-5")}
        >
          {MODE_STATE[mode()].hasData ? "Replace analysis" : "Analyze"}
        </button>
      </footer>
    </Dialog>
  );
}

/** Until a log is loaded the start page's tabs are the only switcher; then the sidebar takes over. */
export const anyLoaded = () => MODES.some((m) => MODE_STATE[m].hasData);

/** Switches between the log types: the mobile top bar and the start page. */
export function ModeTabs(props: { class?: string; testIds?: boolean }) {
  return (
    <div
      role="group"
      aria-label="Log type"
      class={cn(
        "flex justify-center gap-1 rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800",
        TAB_PILL,
        props.class,
      )}
    >
      <For each={MODES}>
        {(m) => {
          const theme = MODE_THEME[m];
          const active = () => appModeState.mode === m;
          return (
            <button
              type="button"
              data-testid={props.testIds ? `app-switcher-${m}` : undefined}
              aria-pressed={ariaBool(active())}
              onClick={() => setMode(m)}
              class={cn(
                "flex flex-1 items-center justify-center gap-1.5 rounded-md py-1 font-semibold transition-colors",
                active() ? theme.segActive : "text-slate-600 dark:text-slate-400",
              )}
            >
              <theme.Icon class="size-3.5" aria-hidden="true" />
              {theme.short}
              <Show when={MODE_STATE[m].hasData && !active()}>
                <span
                  class={cn("size-1.5 animate-pop rounded-full", theme.dot)}
                  aria-hidden="true"
                />
              </Show>
            </button>
          );
        }}
      </For>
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
        class="rounded-md p-2 text-slate-600 transition-colors hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
      >
        <MenuIcon class="size-5" aria-hidden="true" />
      </button>
      <ModeTabs class="flex-1 text-xs" />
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
    <Presence when={toast()}>
      {(message) => (
        <div
          role="status"
          data-testid="toast"
          class="panel-toast fixed inset-x-4 bottom-4 z-[70] rounded-xl bg-slate-900 px-4 py-2.5 text-[13px] font-medium text-white shadow-lg shadow-slate-900/10 sm:inset-x-auto sm:right-5 sm:bottom-5 sm:max-w-sm dark:bg-white dark:text-slate-900"
        >
          {message()}
        </div>
      )}
    </Presence>
  );
}
