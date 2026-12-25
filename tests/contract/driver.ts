/** Runs in the page of `reports.mjs`: looks at the app through its stores, like the UI does. */
import {
  clearMode,
  exportMode,
  submitPaste,
  uploadFiles,
} from "../../src/components/shell/actions";
import {
  fetchMongoDetail,
  fetchMongoLine,
  fetchMongoUserLog,
  reaggregateMongo,
} from "../../src/hooks/useMongoParserWorker";
import { fetchNginxDetail, reaggregateNginx } from "../../src/hooks/useNginxParserWorker";
import {
  fetchEndpointDetail,
  fetchEndpointTimeline,
  reaggregate,
  warmUpPm2,
} from "../../src/hooks/useParserWorker";
import { handleNativePathsUpload } from "../../src/services/nativeBridge";
import { DEFAULT_MONGO_FILTERS, type MongoDetailKind } from "../../src/mongo/types";
import { DEFAULT_NGINX_FILTERS } from "../../src/nginx/types";
import { analysisStore, DEFAULT_FILTERS } from "../../src/store/analysisStore";
import { appModeStore, type AppMode } from "../../src/store/appModeStore";
import { mongoStore } from "../../src/store/mongoStore";
import { nginxStore } from "../../src/store/nginxStore";

const STORES = { pm2: analysisStore, mongo: mongoStore, nginx: nginxStore };
const MODES = ["pm2", "mongo", "nginx"] as const;
const DEFAULTS = {
  pm2: DEFAULT_FILTERS,
  mongo: DEFAULT_MONGO_FILTERS,
  nginx: DEFAULT_NGINX_FILTERS,
};

const isParsing = () => MODES.some((mode) => STORES[mode].getState().isParsing);
const nextTask = () => new Promise((resolve) => setTimeout(resolve));

/** A form field that the test gives the files to. */
export function openPicker(): void {
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.id = "contract-files";
  document.body.append(input);
}

const IMPORT_LIMIT_MS = 60_000;

type Step = { append?: boolean };

/** Waits until every report is there. */
async function parsed(): Promise<void> {
  for (const end = performance.now() + IMPORT_LIMIT_MS; isParsing(); await nextTask()) {
    if (performance.now() > end) throw new Error("The import never ended");
  }
}

/** Imports the picked files like a drop on the page does. */
export async function load(step: Step): Promise<void> {
  const input = document.querySelector<HTMLInputElement>("#contract-files")!;
  const files = [...input.files!];
  input.remove();
  await uploadFiles(files, step.append ? "append" : "replace");
  await parsed();
}

/** Imports files like a drop on the desktop window does. */
export async function loadPaths(paths: string[], step: Step): Promise<void> {
  // The dashboards show why an import failed.
  await handleNativePathsUpload(paths, step.append ? "append" : "replace").catch(() => {});
  await parsed();
}

/** Pastes text into the box of a dashboard. */
export async function paste(mode: AppMode, text: string): Promise<void> {
  appModeStore.getState().setMode(mode);
  submitPaste(mode, text);
  await parsed();
}

/** Clears one dashboard. */
export async function clear(mode: AppMode): Promise<void> {
  clearMode(mode);
  await parsed();
}

/**
 * Imports the picked files, with the warm-up coming right after the parser got them: on a page
 * that just opened, a user can be that fast.
 */
export async function loadBeforeWarmUp(): Promise<void> {
  const { postMessage } = Worker.prototype;
  Worker.prototype.postMessage = function (this: Worker, ...args: [unknown, never]) {
    postMessage.apply(this, args);
    const { type } = args[0] as { type?: string };
    if (type !== "PARSE_FILE") return;
    Worker.prototype.postMessage = postMessage;
    void warmUpPm2();
  } as typeof postMessage;
  await load({});
}

const REAGGREGATE = { pm2: reaggregate, mongo: reaggregateMongo, nginx: reaggregateNginx };

/** What each dashboard has loaded. */
export async function loaded() {
  const shown: Record<string, unknown> = {};
  for (const mode of MODES) {
    const { hasData, error, fileName, fileNames, fileSize, result } = STORES[mode].getState();
    const state = { hasData, error, fileName, fileNames, fileSize };
    if (!hasData) {
      shown[mode] = { ...state, report: null };
      continue;
    }
    // The logs are still there for another filter.
    await REAGGREGATE[mode]();
    const again = STORES[mode].getState().result?.summary;
    shown[mode] = { ...state, report: result, again };
  }
  return shown;
}

/** The report of one dashboard with `filters` in place of the usual ones. */
export async function view(mode: AppMode, filters: object): Promise<unknown> {
  // SAFETY: each mode is given its own filters.
  const setFilters = STORES[mode].getState().setFilters as (filters: object) => void;
  setFilters({ ...DEFAULTS[mode], ...filters });
  await REAGGREGATE[mode]();
  setFilters(DEFAULTS[mode]);
  return STORES[mode].getState().result;
}

/** What the drawers show about the first rows of the loaded reports. */
export async function details() {
  await Promise.all([reaggregate(), reaggregateMongo(), reaggregateNginx()]);
  // The busiest endpoint, whatever the order of rows with the same numbers.
  const [endpoint] = analysisStore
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
export async function workbook(mode: AppMode): Promise<string> {
  appModeStore.getState().setMode(mode);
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
    await exportMode(mode);
    const bytes = new Uint8Array(await (await saved).arrayBuffer());
    return bytes.toBase64();
  } finally {
    globalThis.Date = RealDate;
    URL.createObjectURL = createObjectURL;
    HTMLAnchorElement.prototype.click = click;
  }
}
