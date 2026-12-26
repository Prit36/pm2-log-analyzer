/** Runs in the page of `reports.mjs`: uses the app through its session and stores, like the UI. */
import { DASHBOARDS } from "../../src/components/shell/dashboards";
import { LOG_KINDS, type LogKind } from "../../src/logs/kind";
import { DEFAULT_MONGO_FILTERS, type MongoDetailKind } from "../../src/mongo/types";
import { DEFAULT_NGINX_FILTERS } from "../../src/nginx/types";
import { DEFAULT_PM2_FILTERS } from "../../src/pm2/types";
import {
  fetchEndpointDetail,
  fetchEndpointTimeline,
  fetchMongoDetail,
  fetchMongoLine,
  fetchMongoUserLog,
  fetchNginxDetail,
} from "../../src/session/details";
import { cancelImport, clearLogs, importFiles, importText } from "../../src/session/imports";
import { refresh, warmUp } from "../../src/session/reports";
import { appStore } from "../../src/store/appStore";
import { mongoStore } from "../../src/store/mongoStore";
import { nginxStore } from "../../src/store/nginxStore";
import { pm2Store } from "../../src/store/pm2Store";
import { LOG_STORES } from "../../src/store/stores";

/** A form field that the test gives the files to. */
export function openPicker(): void {
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.id = "contract-files";
  document.body.append(input);
}

const IMPORT_LIMIT_MS = 60_000;

type Step = { append?: boolean; cancel?: boolean };

/** Cancels the next import as soon as its progress shows. */
function cancelAtProgress(): void {
  let isCancelled = false;
  appStore.subscribe(({ importPercent }) => {
    if (isCancelled || !importPercent) return;
    isCancelled = true;
    cancelImport();
  });
}

/** Waits for an import and returns the message that the app shows then. */
async function settle(importing: Promise<void>): Promise<string | null> {
  const limit = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error("The import never ended")), IMPORT_LIMIT_MS);
  });
  // The message of the step before.
  appStore.setState({ toast: null });
  await Promise.race([importing, limit]);
  // How long it took differs every time.
  return appStore.getState().toast?.replace(/ in [\d.]+m?s$/, "") ?? null;
}

/** Imports the picked files like a drop on the page does. */
export async function load({ append = false, cancel }: Step): Promise<string | null> {
  const input = document.querySelector<HTMLInputElement>("#contract-files")!;
  const files = [...input.files!];
  input.remove();
  if (cancel) cancelAtProgress();
  return settle(importFiles(files, append));
}

/** Imports files like a drop on the desktop window does. */
export async function loadPaths(paths: string[], { append = false, cancel }: Step) {
  if (cancel) cancelAtProgress();
  return settle(importFiles(paths, append));
}

/** Imports text like the paste box of a dashboard does. */
export async function paste(kind: LogKind, text: string): Promise<string | null> {
  appStore.getState().setMode(kind);
  return settle(importText(kind, text));
}

export const chooseDashboard = (kind: LogKind) => appStore.getState().setMode(kind);

export const clear = (kind: LogKind): void => clearLogs(kind);

/**
 * Imports the picked files, with the warm-up coming right after the parser got them: on a page
 * that just opened, a user can be that fast.
 */
export async function loadBeforeWarmUp(): Promise<string | null> {
  const { postMessage } = Worker.prototype;
  Worker.prototype.postMessage = function (this: Worker, ...args: [unknown, never]) {
    postMessage.apply(this, args);
    const { name } = args[0] as { name?: string };
    if (name !== "file") return;
    Worker.prototype.postMessage = postMessage;
    void warmUp("pm2");
  } as typeof postMessage;
  return load({});
}

/** What each dashboard has loaded. */
export async function loaded() {
  const shown: Record<string, unknown> = {};
  for (const kind of LOG_KINDS) {
    const { hasData, files, result } = LOG_STORES[kind].getState();
    const fileNames = files.map(({ name }) => name);
    const fileSize = files.reduce((sum, { size }) => sum + size, 0);
    if (!hasData) {
      shown[kind] = { hasData, fileNames, fileSize, report: null };
      continue;
    }
    // The logs are still there for another filter.
    await refresh(kind);
    const again = LOG_STORES[kind].getState().result?.summary;
    shown[kind] = { hasData, fileNames, fileSize, report: result, again };
  }
  return shown;
}

const DEFAULTS = {
  pm2: DEFAULT_PM2_FILTERS,
  mongo: DEFAULT_MONGO_FILTERS,
  nginx: DEFAULT_NGINX_FILTERS,
};

/** The report of one dashboard with `filters` in place of the usual ones. */
export async function view(kind: LogKind, filters: object): Promise<unknown> {
  // SAFETY: each kind is given its own filters.
  const { setFilters } = LOG_STORES[kind].getState() as { setFilters: (filters: object) => void };
  setFilters({ ...DEFAULTS[kind], ...filters });
  await refresh(kind);
  setFilters(DEFAULTS[kind]);
  return LOG_STORES[kind].getState().result;
}

/** What the drawers show about the first rows of the loaded reports. */
export async function details() {
  await Promise.all(LOG_KINDS.map(refresh));
  // The busiest endpoint, whatever the order of rows with the same numbers.
  const [endpoint] = pm2Store
    .getState()
    .result!.api.toSorted((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1));
  const { method, path } = endpoint!;
  const mongo = mongoStore.getState().result!;
  const nginx = nginxStore.getState().result!;
  const user = mongo.users[0]!.name;
  const keys: [MongoDetailKind, string][] = [
    ["shape", mongo.shapes[0]!.id],
    ["collection", mongo.collections[0]!.ns],
    ["client", mongo.clients[0]!.name],
    ["user", user],
  ];
  const mongoDetails: Record<string, unknown> = {};
  for (const [kind, key] of keys) mongoDetails[kind] = await fetchMongoDetail(kind, key);
  const page = { name: user, kind: "all", oldestFirst: false, offset: 5, limit: 20 } as const;
  const { value } = nginx.clients[0]!;
  return {
    "pm2 timeline": await fetchEndpointTimeline(method, path),
    "pm2 endpoint": await fetchEndpointDetail(method, path),
    ...mongoDetails,
    "mongo query line": await fetchMongoLine("query", mongo.operations[0]!.row),
    "mongo user log": await fetchMongoUserLog(page),
    "nginx client": await fetchNginxDetail(
      { kind: "client", key: value, focus: { field: "client", values: [value], label: value } },
      "duration",
    ),
    "nginx status": await fetchNginxDetail({ kind: "status", key: "404", status: 404 }, "time"),
  };
}

/** The Excel report of one dashboard as base64, made at a fixed time. */
export async function workbook(kind: LogKind): Promise<string> {
  appStore.getState().setMode(kind);
  const { createObjectURL } = URL;
  const { click } = HTMLAnchorElement.prototype;
  const RealDate = Date;
  const now = Date.UTC(2026, 0, 31, 12);
  globalThis.Date = class extends RealDate {
    constructor(...args: [] | [number]) {
      super(...(args.length ? args : ([now] as const)));
    }
    static override now = () => now;
  } as DateConstructor;
  try {
    const saved = new Promise<Blob>((resolve) => {
      URL.createObjectURL = (blob) => {
        if (blob instanceof Blob && blob.type.includes("sheet")) resolve(blob);
        return createObjectURL(blob);
      };
      HTMLAnchorElement.prototype.click = () => {};
    });
    await DASHBOARDS[kind].exportReport();
    const bytes = new Uint8Array(await (await saved).arrayBuffer());
    return bytes.toBase64();
  } finally {
    globalThis.Date = RealDate;
    URL.createObjectURL = createObjectURL;
    HTMLAnchorElement.prototype.click = click;
  }
}
