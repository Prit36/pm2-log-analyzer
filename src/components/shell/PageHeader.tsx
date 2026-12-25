import { Show } from "solid-js";
import type { LogKind } from "../../logs/kind";
import { formatBytes, formatDate, formatNum } from "../../preferences/numbers";
import { cancelImport, clearLogs } from "../../session/imports";
import { appState, appStore } from "../../store/appStore";
import { LOG_STATES } from "../../store/stores";
import { cn } from "../../utils/cn";
import {
  ClipboardPaste,
  Download,
  FolderOpen,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Trash2,
} from "../ui/icons";
import { buttonClass, Menu, MenuItem, solidButtonBase } from "../ui/primitives";
import { KIND_THEME } from "../ui/theme";
import { DASHBOARDS } from "./dashboards";
import { chooseFiles } from "./imports";

const { setPasteOpen } = appStore.getState();

function dateRange(dates: string[] | undefined): string | null {
  if (!dates || dates.length === 0) return null;
  if (dates.length === 1) return formatDate(dates[0]);
  return `${formatDate(dates[0])} – ${formatDate(dates[dates.length - 1])} · ${dates.length} days`;
}

/** What is loaded, in one line beside the title: "day-out.log · 5.4 MB · 11/17/2026". */
function sourceSummary(kind: LogKind): string {
  const { files, result } = LOG_STATES[kind];
  const parts = [
    files.length === 0
      ? "Pasted text"
      : files.length === 1
        ? files[0]!.name
        : `${formatNum(files.length)} files`,
  ];
  const size = files.reduce((sum, file) => sum + file.size, 0);
  if (size > 0) parts.push(formatBytes(size));
  const range = dateRange(result?.dates);
  if (range) parts.push(range);
  return parts.join(" · ");
}

/** A dashboard's title row: what is loaded on the left, the import and export actions on the right. */
export function PageHeader(props: { kind: LogKind }) {
  const { kind } = props;
  const theme = KIND_THEME[kind];
  const { title, exportReport } = DASHBOARDS[kind];
  const isImporting = () => appState.importPercent !== null;

  return (
    <div class="flex flex-wrap items-center gap-x-3 gap-y-2 pt-4">
      <h1 class="text-lg font-semibold tracking-tight text-slate-900 dark:text-white">{title()}</h1>
      <span
        class="min-w-0 truncate text-xs text-slate-500 tabular-nums dark:text-slate-400"
        title={LOG_STATES[kind].files.map((f) => `${f.name} (${formatBytes(f.size)})`).join("\n")}
      >
        {sourceSummary(kind)}
      </span>

      <div class="ml-auto flex items-center gap-1.5">
        <Show when={isImporting()}>
          <span
            role="status"
            class={cn("animate-late text-xs font-medium tabular-nums", theme.text)}
          >
            Updating… {appState.importPercent}%
          </span>
          <button
            type="button"
            onClick={cancelImport}
            class="mr-1.5 animate-late text-xs font-medium text-rose-600 hover:underline dark:text-rose-400"
          >
            Cancel
          </button>
        </Show>
        <button
          type="button"
          disabled={isImporting()}
          onClick={() => void chooseFiles(true)}
          class={cn(solidButtonBase, theme.solid)}
        >
          <Plus class="size-4" aria-hidden="true" />
          Add logs
        </button>
        <Menu
          label={<MoreHorizontal class="size-4" aria-label="More import options" />}
          summaryClass={cn(buttonClass, "w-8 px-0")}
        >
          <MenuItem onClick={() => void chooseFiles(false)} disabled={isImporting()}>
            <RefreshCw class="size-3.5" aria-hidden="true" /> Replace with files…
          </MenuItem>
          <MenuItem onClick={() => void chooseFiles(true, true)} disabled={isImporting()}>
            <FolderOpen class="size-3.5" aria-hidden="true" /> Add folder…
          </MenuItem>
          <MenuItem onClick={() => void chooseFiles(false, true)} disabled={isImporting()}>
            <FolderOpen class="size-3.5" aria-hidden="true" /> Replace with folder…
          </MenuItem>
          <MenuItem onClick={() => setPasteOpen(true)} disabled={isImporting()}>
            <ClipboardPaste class="size-3.5" aria-hidden="true" /> Paste log lines…
          </MenuItem>
          <div class="my-1 h-px bg-slate-100 dark:bg-slate-800" />
          <MenuItem tone="danger" onClick={() => clearLogs(kind)}>
            <Trash2 class="size-3.5" aria-hidden="true" /> Clear {theme.short} analysis
          </MenuItem>
        </Menu>
        <button
          type="button"
          disabled={isImporting()}
          onClick={() => void exportReport()}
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
