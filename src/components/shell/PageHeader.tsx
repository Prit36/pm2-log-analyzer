import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import ClipboardPaste from "@lucide/solid/icons/clipboard-paste";
import Download from "@lucide/solid/icons/download";
import FolderOpen from "@lucide/solid/icons/folder-open";
import MoreHorizontal from "@lucide/solid/icons/ellipsis";
import Plus from "@lucide/solid/icons/plus";
import RefreshCw from "@lucide/solid/icons/refresh-cw";
import Trash2 from "@lucide/solid/icons/trash";
import type { AppMode } from "../../store/appModeStore";
import { analysisState } from "../../store/analysisStore";
import { mongoState } from "../../store/mongoStore";
import { nginxState } from "../../store/nginxStore";
import { formatBytes, formatDate, formatNum } from "../../utils/format";
import { cn } from "../../utils/cn";
import { MODE_THEME } from "../ui/theme";
import { buttonClass, Menu, MenuItem, solidButtonBase } from "../ui/primitives";
import { cancelParse, chooseFiles, clearMode, exportMode, openPaste } from "./actions";

const STATE = { pm2: analysisState, mongo: mongoState, nginx: nginxState } as const;

function sourceFiles(mode: AppMode): { name: string; size: number }[] {
  return mode === "nginx" ? nginxState.sources : STATE[mode].loadedFiles;
}

function dateRange(dates: string[] | undefined): string | null {
  if (!dates || dates.length === 0) return null;
  if (dates.length === 1) return formatDate(dates[0]);
  return `${formatDate(dates[0])} – ${formatDate(dates[dates.length - 1])} · ${dates.length} days`;
}

/** What is loaded, in one line beside the title: "day-out.log · 5.4 MB · 11/17/2026". */
function sourceSummary(mode: AppMode): string {
  const info = STATE[mode];
  const files = sourceFiles(mode);
  const size = files.reduce((sum, f) => sum + f.size, 0);
  const parts = [
    info.sourceKind === "paste"
      ? "Pasted text"
      : files.length === 1
        ? files[0]!.name
        : `${formatNum(files.length)} files`,
  ];
  if (info.sourceKind !== "paste" && size > 0) parts.push(formatBytes(size));
  const range = dateRange(info.result?.dates);
  if (range) parts.push(range);
  return parts.join(" · ");
}

/** A dashboard's title row: what is loaded on the left, the import and export actions on the right. */
export function PageHeader(props: { mode: AppMode; title: JSX.Element }) {
  const mode = props.mode;
  const theme = MODE_THEME[mode];
  const info = () => STATE[mode];

  return (
    <div class="flex flex-wrap items-center gap-x-3 gap-y-2 pt-4">
      <h1 class="text-lg font-semibold tracking-tight text-slate-900 dark:text-white">
        {props.title}
      </h1>
      <span
        class="min-w-0 truncate text-xs text-slate-500 tabular-nums dark:text-slate-400"
        title={sourceFiles(mode)
          .map((f) => `${f.name} (${formatBytes(f.size)})`)
          .join("\n")}
      >
        {sourceSummary(mode)}
      </span>

      <div class="ml-auto flex items-center gap-1.5">
        <Show when={info().isParsing}>
          <span
            role="status"
            class={cn("animate-late text-xs font-medium tabular-nums", theme.text)}
          >
            Updating… {info().progress?.percent ?? 0}%
          </span>
          <button
            type="button"
            onClick={() => cancelParse(mode)}
            class="mr-1.5 animate-late text-xs font-medium text-rose-600 hover:underline dark:text-rose-400"
          >
            Cancel
          </button>
        </Show>
        <button
          type="button"
          disabled={info().isParsing}
          onClick={() => chooseFiles("append")}
          class={cn(solidButtonBase, theme.solid)}
        >
          <Plus class="size-4" aria-hidden="true" />
          Add logs
        </button>
        <Menu
          label={<MoreHorizontal class="size-4" aria-label="More import options" />}
          summaryClass={cn(buttonClass, "w-8 px-0")}
        >
          <MenuItem onClick={() => chooseFiles("replace")} disabled={info().isParsing}>
            <RefreshCw class="size-3.5" aria-hidden="true" /> Replace with files…
          </MenuItem>
          <MenuItem onClick={() => chooseFiles("append", true)} disabled={info().isParsing}>
            <FolderOpen class="size-3.5" aria-hidden="true" /> Add folder…
          </MenuItem>
          <MenuItem onClick={() => chooseFiles("replace", true)} disabled={info().isParsing}>
            <FolderOpen class="size-3.5" aria-hidden="true" /> Replace with folder…
          </MenuItem>
          <MenuItem onClick={() => openPaste(true)} disabled={info().isParsing}>
            <ClipboardPaste class="size-3.5" aria-hidden="true" /> Paste log lines…
          </MenuItem>
          <div class="my-1 h-px bg-slate-100 dark:bg-slate-800" />
          <MenuItem tone="danger" onClick={() => clearMode(mode)}>
            <Trash2 class="size-3.5" aria-hidden="true" /> Clear {theme.short} analysis
          </MenuItem>
        </Menu>
        <button
          type="button"
          disabled={info().isParsing}
          onClick={() => void exportMode(mode)}
          class={buttonClass}
          title="Export to Excel"
        >
          <Download class="size-4" aria-hidden="true" />
          Export
        </button>
      </div>
    </div>
  );
}
