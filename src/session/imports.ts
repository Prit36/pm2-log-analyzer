/** Loads logs into the dashboards, and clears them. */

import type { ImportOptions, ImportSummary, LoadedLogs, LogSource } from "../engine/engine";
import { LOG_KINDS, type LogKind } from "../logs/kind";
import { appStore } from "../store/appStore";
import { errorMessage } from "../utils/errors";
import { formatMs, formatNum, plural, unreadMessage } from "../preferences/numbers";
import { recordImport } from "./bench";
import { engine } from "./engine";
import { filtersOf, forgetLogs, showLogs } from "./reports";

const { setImportPercent, setMode, showToast } = appStore.getState();

let lastImport = 0;
/** The import whose logs a dashboard shows, or the last one before it was cleared. */
const shown: Record<LogKind, number> = { pm2: 0, mongo: 0, nginx: 0 };

/** Adds the logs in files to the loaded ones, or puts them in their place. */
export function importFiles(sources: LogSource[], append: boolean): Promise<void> {
  return run(append, (options) => engine.importFiles(sources, options));
}

/** Shows pasted lines in place of the loaded logs of a kind. */
export function importText(kind: LogKind, text: string): Promise<void> {
  return run(false, (options) => engine.importText(kind, text, options));
}

export function cancelImport(): void {
  lastImport++;
  setImportPercent(null);
  engine.cancel();
}

/** Forgets the logs of a kind. This also stops the running import, which may add some. */
export function clearLogs(kind: LogKind): void {
  shown[kind] = ++lastImport;
  setImportPercent(null);
  engine.clear(kind);
  forgetLogs(kind);
}

async function run(
  append: boolean,
  start: (options: ImportOptions) => Promise<ImportSummary | undefined>,
): Promise<void> {
  const number = ++lastImport;
  const pm2 = filtersOf("pm2");
  const filters = {
    // The store drops the day as well when other logs take the place of the loaded ones.
    pm2: append ? pm2 : { ...pm2, dateFilter: "all" },
    mongo: filtersOf("mongo"),
    nginx: filtersOf("nginx"),
  };
  const loaded: LoadedLogs = {};
  setImportPercent(0);
  try {
    const summary = await start({
      append,
      filters,
      unknownKind: appStore.getState().mode,
      onLogsLost: logsLost,
      onProgress: (percent) => {
        if (number === lastImport) setImportPercent(percent);
      },
      onReport: (kind, report, files) => {
        // Even that of a cancelled import, as the engine has the logs by then.
        if (number < shown[kind]) return;
        shown[kind] = number;
        Object.assign(loaded, { [kind]: { report, files } });
        showLogs(kind, report, files, append, filters[kind]);
      },
    });
    if (!summary || number !== lastImport) return;
    setImportPercent(null);
    finish(loaded, summary);
  } catch (error) {
    if (number !== lastImport) return;
    setImportPercent(null);
    recordImport({}, 0);
    showToast(errorMessage(error));
  }
}

function logsLost(kind: LogKind) {
  forgetLogs(kind);
  showToast("The parser stopped. Reload the affected logs to continue.");
}

function finish(loaded: LoadedLogs, { unread, alreadyIn, wallMs }: ImportSummary) {
  for (const { name, error } of unread) console.warn(`Could not read ${name}: ${error}`);
  const kinds = LOG_KINDS.filter((kind) => loaded[kind]);
  recordImport(loaded, wallMs);
  const wanted = kinds.length > 0 ? kinds : alreadyIn;
  const { mode } = appStore.getState();
  if (kinds.length === 1 || (wanted.length > 0 && !wanted.includes(mode))) setMode(wanted.at(-1)!);
  if (unread.length > 0) showToast(unreadMessage(unread.map(({ name }) => name)));
  else if (kinds.length > 0) showToast(loadedMessage(loaded, wallMs));
  else if (alreadyIn.length > 0) {
    showToast("All selected files are already loaded (identical content)");
  } else showToast("No valid API, MongoDB or Nginx logs found in the selected files");
}

/** Such as "Parsed 1,234 requests and 5,000 MongoDB lines (56 slow) in 410ms". */
function loadedMessage({ pm2, mongo, nginx }: LoadedLogs, wallMs: number): string {
  const parts: string[] = [];
  if (pm2) parts.push(plural(pm2.report.summary.matched, "request"));
  if (mongo) {
    const { totalLines, summary } = mongo.report;
    parts.push(`${plural(totalLines, "MongoDB line")} (${formatNum(summary.count)} slow)`);
  }
  if (nginx) parts.push(plural(nginx.report.summary.count, "Nginx request"));
  const list = new Intl.ListFormat("en").format(parts);
  return `Parsed ${list} in ${formatMs(wallMs)}`;
}
