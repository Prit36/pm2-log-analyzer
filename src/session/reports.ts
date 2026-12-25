/** The reports that the dashboards show: which ones are current, and new ones for other filters. */

import type { Filters, Reports } from "../engine/engine";
import type { LogFile } from "../logs/logFile";
import type { LogKind } from "../logs/kind";
import { appStore } from "../store/appStore";
import type { StoreApi } from "../utils/createStore";
import type { LogState } from "../store/logStore";
import { LOG_STORES } from "../store/stores";
import { errorMessage } from "../utils/errors";
import { recordReport } from "./bench";
import { engine } from "./engine";

type Stores = { [Kind in LogKind]: StoreApi<LogState<Reports[Kind], Filters[Kind]>> };
const stores: Stores = LOG_STORES;

export const filtersOf = <Kind extends LogKind>(kind: Kind): Filters[Kind] =>
  stores[kind].getState().filters;

/** Counts what makes an earlier answer about a kind of logs useless: other logs or filters. */
const changes: Record<LogKind, number> = { pm2: 0, mongo: 0, nginx: 0 };

/** Shows newly loaded logs, whose report was made with `filters`. */
export function showLogs<Kind extends LogKind>(
  kind: Kind,
  report: Reports[Kind],
  files: LogFile[],
  append: boolean,
  filters: Filters[Kind],
): void {
  changes[kind]++;
  stores[kind].getState().load(report, files, append);
  // The user can have picked others during the import.
  if (JSON.stringify(filtersOf(kind)) !== JSON.stringify(filters)) void refresh(kind);
}

export function forgetLogs(kind: LogKind): void {
  changes[kind]++;
  stores[kind].getState().clear();
}

/** Shows the report for the filters that are set. */
export async function refresh(kind: LogKind): Promise<void> {
  const change = ++changes[kind];
  const startedAt = performance.now();
  try {
    await show(kind, () => change === changes[kind]);
    if (change === changes[kind]) recordReport(performance.now() - startedAt);
  } catch (error) {
    if (change === changes[kind]) appStore.getState().showToast(errorMessage(error));
  }
}

async function show<Kind extends LogKind>(kind: Kind, isCurrent: () => boolean): Promise<void> {
  const report = await engine.report(kind, filtersOf(kind));
  if (isCurrent()) stores[kind].getState().setResult(report);
}

export function applyFilters<Kind extends LogKind>(
  kind: Kind,
  patch: Partial<Filters[Kind]>,
): Promise<void> {
  stores[kind].getState().setFilters(patch);
  return refresh(kind);
}

export function resetFilters(kind: LogKind): Promise<void> {
  stores[kind].getState().resetFilters();
  return refresh(kind);
}

/** Gets ready for the first import of a kind of logs, and gives a report to try its page with. */
export const warmUp = <Kind extends LogKind>(kind: Kind): Promise<Reports[Kind]> =>
  engine.warmUp(kind, filtersOf(kind));
