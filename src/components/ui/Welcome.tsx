import { ClipboardPaste, FolderOpen, UploadCloud } from "lucide-react";
import type { AppMode } from "../../store/appModeStore";
import type { ParseProgress } from "../../store/analysisStore";
import { cn } from "../../utils/cn";
import { MODE_THEME } from "./theme";
import { ghostButtonClass, Panel } from "./primitives";
import { cancelParse, chooseFiles, openPaste } from "../shell/actions";

/** Start page: one large drop target, one example line, and the panels a load fills. */
export function Welcome({
  mode,
  title,
  formats,
  example,
  panels,
  isParsing,
  progress,
}: {
  mode: AppMode;
  title: string;
  formats: string;
  example: string;
  panels: [string, string];
  isParsing: boolean;
  progress: ParseProgress | null;
}) {
  const theme = MODE_THEME[mode];
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-6 lg:px-8 lg:py-8">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
          {title}
        </h1>
        <p className="mt-1 text-[13px] text-slate-500 dark:text-slate-400">{theme.tagline}</p>
      </div>

      {isParsing ? (
        <div
          role="status"
          className="flex min-h-64 flex-col items-center justify-center gap-4 rounded-2xl border border-slate-200 bg-white p-8 dark:border-slate-800 dark:bg-slate-900"
        >
          <span className="text-sm font-medium text-slate-700 capitalize dark:text-slate-200">
            {progress?.stage ?? "Reading"}…
          </span>
          <div className="h-2 w-full max-w-md overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
            <div
              className={cn("h-full rounded-full transition-[width] duration-150", theme.dot)}
              style={{ width: `${progress?.percent ?? 0}%` }}
            />
          </div>
          <span className="font-mono-data text-2xl font-semibold tabular-nums text-slate-900 dark:text-white">
            {progress?.percent ?? 0}%
          </span>
          <button
            type="button"
            onClick={() => cancelParse(mode)}
            className="text-[13px] font-medium text-rose-600 hover:underline dark:text-rose-400"
          >
            Cancel
          </button>
        </div>
      ) : (
        <div className="rounded-2xl border-2 border-dashed border-slate-300 bg-white transition-colors hover:border-slate-400 dark:border-slate-700 dark:bg-slate-900 dark:hover:border-slate-600">
          <button
            type="button"
            onClick={() => chooseFiles("replace")}
            className="group flex w-full flex-col items-center gap-3 rounded-t-2xl px-6 pt-10 pb-4 text-center"
          >
            <span
              className={cn(
                "flex size-14 items-center justify-center rounded-2xl transition-transform group-hover:-translate-y-0.5",
                theme.soft,
              )}
            >
              <UploadCloud className="size-7" aria-hidden />
            </span>
            <span className="text-base font-semibold text-slate-900 dark:text-white">
              Drop log files anywhere, or <span className={theme.text}>browse</span>
            </span>
            <span className="max-w-lg text-[13px] text-slate-500 dark:text-slate-400">
              {formats}
            </span>
          </button>
          <div className="flex flex-wrap items-center justify-center gap-1 pb-4">
            <button
              type="button"
              onClick={() => chooseFiles("replace", true)}
              className={ghostButtonClass}
            >
              <FolderOpen className="size-4" aria-hidden />
              Choose a folder
            </button>
            <button type="button" onClick={() => openPaste(true)} className={ghostButtonClass}>
              <ClipboardPaste className="size-4" aria-hidden />
              Paste log lines
            </button>
          </div>
          <div className="border-t border-dashed border-slate-200 px-6 py-3 text-center dark:border-slate-800">
            <code className="font-mono-data text-xs break-all text-slate-500 dark:text-slate-400">
              {example}
            </code>
          </div>
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-5">
        <Panel title={panels[0]} className="lg:col-span-3">
          <SkeletonRows />
        </Panel>
        <Panel title={panels[1]} className="lg:col-span-2">
          <div className="flex h-[188px] items-end gap-1.5 px-4 pt-6 pb-4" aria-hidden>
            {[30, 45, 38, 60, 52, 75, 64, 82, 70, 58, 44, 36].map((h, i) => (
              <span
                key={i}
                className="flex-1 rounded-t bg-slate-100 dark:bg-slate-800/80"
                style={{ height: `${h}%` }}
              />
            ))}
          </div>
        </Panel>
      </div>
    </div>
  );
}

function SkeletonRows() {
  return (
    <div className="divide-y divide-slate-100 dark:divide-slate-800" aria-hidden>
      {[72, 58, 66, 44, 52].map((w, i) => (
        <div key={i} className="flex items-center gap-3 px-4 py-2.5">
          <span className="h-4 w-12 rounded bg-slate-100 dark:bg-slate-800" />
          <span className="h-3 rounded bg-slate-100 dark:bg-slate-800" style={{ width: `${w}%` }} />
          <span className="ml-auto h-3 w-10 rounded bg-slate-100 dark:bg-slate-800" />
        </div>
      ))}
    </div>
  );
}
