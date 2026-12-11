import { useState, type DragEvent } from "react";
import { FilePlus2, Menu as MenuIcon, RefreshCw, X } from "lucide-react";
import { useAppModeStore, type AppMode } from "../../store/appModeStore";
import { useAnalysisStore } from "../../store/analysisStore";
import { useMongoStore } from "../../store/mongoStore";
import { useNginxStore } from "../../store/nginxStore";
import { ARCHIVE_ACCEPT } from "../../utils/archiveFormats";
import { formatBytes } from "../../utils/format";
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

const { setMode } = useAppModeStore.getState();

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

/** Hidden pickers for the current mode; test ids match the bench scripts. */
export function FileInputs({ mode }: { mode: AppMode }) {
  return (
    <div key={mode} className="hidden">
      <input
        ref={bindFileInput}
        type="file"
        multiple
        accept={ACCEPT[mode]}
        data-testid={INPUT_IDS[mode].file}
        onChange={onFilesChosen}
      />
      <input
        ref={bindFolderInput}
        type="file"
        multiple
        accept={ACCEPT[mode]}
        data-testid={INPUT_IDS[mode].folder}
        onChange={onFilesChosen}
      />
    </div>
  );
}

function useCurrentHasData(mode: AppMode): boolean {
  const pm2 = useAnalysisStore((s) => s.hasData);
  const mongo = useMongoStore((s) => s.hasData);
  const nginx = useNginxStore((s) => s.hasData);
  return mode === "pm2" ? pm2 : mode === "mongo" ? mongo : nginx;
}

/** Full-window drop target. With data loaded, the user picks add vs replace by where they drop. */
export function DropOverlay({ onDone }: { onDone: () => void }) {
  const mode = useAppModeStore((s) => s.mode);
  const hasData = useCurrentHasData(mode);
  const [over, setOver] = useState<UploadMode | null>(null);
  const theme = MODE_THEME[mode];

  const zone = (target: UploadMode) => ({
    onDragOver: (e: DragEvent) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setOver(target);
    },
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const files = Array.from(e.dataTransfer.files);
      onDone();
      void uploadFiles(files, target);
    },
  });

  const zones: { mode: UploadMode; title: string; detail: string; Icon: typeof FilePlus2 }[] =
    hasData
      ? [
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
        ]
      : [
          {
            mode: "replace",
            title: "Drop to analyze",
            detail:
              "Logs, folders and archives. PM2, MongoDB and Nginx logs are detected automatically.",
            Icon: FilePlus2,
          },
        ];

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/50 p-6 backdrop-blur-sm"
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={(e) => {
        if (e.relatedTarget === null) onDone();
      }}
      onDrop={(e) => {
        e.preventDefault();
        onDone();
      }}
    >
      <div className={cn("grid w-full max-w-3xl gap-4", zones.length > 1 && "sm:grid-cols-2")}>
        {zones.map((z) => (
          <div
            key={z.mode}
            {...zone(z.mode)}
            onDragLeave={() => setOver(null)}
            className={cn(
              "flex min-h-56 flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed bg-white/95 p-8 text-center transition-all dark:bg-slate-900/95",
              over === z.mode
                ? "scale-[1.02] border-current shadow-2xl " + theme.text
                : "border-slate-300 dark:border-slate-600",
            )}
          >
            <span
              className={cn("flex size-12 items-center justify-center rounded-full", theme.soft)}
            >
              <z.Icon className="size-6" aria-hidden />
            </span>
            <span className="text-base font-semibold text-slate-900 dark:text-white">
              {z.title}
            </span>
            <span className="max-w-xs text-[13px] text-slate-500 dark:text-slate-400">
              {z.detail}
            </span>
          </div>
        ))}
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

function usePasteOpen(mode: AppMode): boolean {
  const pm2 = useAnalysisStore((s) => s.pasteOpen);
  const mongo = useMongoStore((s) => s.pasteOpen);
  const nginx = useNginxStore((s) => s.pasteOpen);
  return mode === "pm2" ? pm2 : mode === "mongo" ? mongo : nginx;
}

export function PasteDialog() {
  const mode = useAppModeStore((s) => s.mode);
  const open = usePasteOpen(mode);
  const [text, setText] = useState("");
  if (!open) return null;
  const theme = MODE_THEME[mode];
  const size = new Blob([text]).size;

  return (
    <div
      className="fixed inset-0 z-[55] flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm"
      onKeyDown={(e) => {
        if (e.key === "Escape") openPaste(false);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="paste-title"
        className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900"
      >
        <div className="flex items-center gap-3 border-b border-slate-100 px-5 py-4 dark:border-slate-800">
          <span className={cn("flex size-8 items-center justify-center rounded-lg", theme.soft)}>
            <theme.Icon className="size-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <h2
              id="paste-title"
              className="text-[15px] font-semibold text-slate-900 dark:text-white"
            >
              Paste {theme.label} log lines
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Replaces the current {theme.short} analysis · up to {formatBytes(PASTE_LIMIT_BYTES)} ·
              not saved anywhere
            </p>
          </div>
          <button
            type="button"
            onClick={() => openPaste(false)}
            aria-label="Close"
            className="ml-auto rounded-md p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-2 p-5">
          <textarea
            autoFocus
            data-testid={mode === "nginx" ? "nginx-paste" : undefined}
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={12}
            placeholder={PASTE_HINT[mode]}
            className={cn(
              inputClass,
              theme.ring,
              "h-auto min-h-60 w-full resize-y py-2 font-mono-data text-xs leading-relaxed",
            )}
          />
        </div>
        <div className="flex items-center gap-2 border-t border-slate-100 px-5 py-3 dark:border-slate-800">
          <span
            className={cn(
              "text-xs tabular-nums",
              size > PASTE_LIMIT_BYTES ? "text-rose-600 dark:text-rose-400" : "text-slate-500",
            )}
          >
            {text ? formatBytes(size) : ""}
          </span>
          <button
            type="button"
            onClick={() => openPaste(false)}
            className={cn(buttonClass, "ml-auto")}
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid={mode === "nginx" ? "nginx-analyze-paste" : undefined}
            disabled={!text.trim()}
            onClick={() => {
              if (submitPaste(mode, text)) setText("");
            }}
            className={cn(solidButtonBase, theme.solid)}
          >
            Analyze
          </button>
        </div>
      </div>
    </div>
  );
}

export function MobileBar({ onMenu }: { onMenu: () => void }) {
  const mode = useAppModeStore((s) => s.mode);
  const loaded = {
    pm2: useAnalysisStore((s) => s.hasData),
    mongo: useMongoStore((s) => s.hasData),
    nginx: useNginxStore((s) => s.hasData),
  };
  return (
    <div className="sticky top-0 z-30 flex h-12 shrink-0 items-center gap-2 border-b border-slate-200 bg-white/90 px-2 backdrop-blur lg:hidden dark:border-slate-800 dark:bg-slate-950/90">
      <button
        type="button"
        onClick={onMenu}
        aria-label="Open menu"
        className="rounded-md p-2 text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
      >
        <MenuIcon className="size-5" aria-hidden />
      </button>
      <div className="flex flex-1 justify-center gap-1 rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
        {MODES.map((m) => {
          const theme = MODE_THEME[m];
          return (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
              className={cn(
                "relative flex flex-1 items-center justify-center gap-1.5 rounded-md py-1 text-xs font-semibold",
                mode === m ? theme.segActive : "text-slate-600 dark:text-slate-400",
              )}
            >
              <theme.Icon className="size-3.5" aria-hidden />
              {theme.short}
              {loaded[m] && mode !== m && (
                <span className={cn("size-1.5 rounded-full", theme.dot)} aria-hidden />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function Toast() {
  const mode = useAppModeStore((s) => s.mode);
  const pm2 = useAnalysisStore((s) => s.toast);
  const mongo = useMongoStore((s) => s.toast);
  const nginx = useNginxStore((s) => s.toast);
  const toast = mode === "nginx" ? nginx : mode === "mongo" ? (mongo ?? pm2) : (pm2 ?? mongo);
  if (!toast) return null;
  return (
    <div
      role="status"
      data-testid="toast"
      className="fixed inset-x-4 bottom-4 z-[70] rounded-lg bg-slate-900 px-4 py-2.5 text-[13px] font-medium text-white shadow-xl sm:inset-x-auto sm:right-5 sm:bottom-5 sm:max-w-sm dark:bg-white dark:text-slate-900"
    >
      {toast}
    </div>
  );
}
