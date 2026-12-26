import type { LogFile } from "../../logs/logFile";
import { LOG_KINDS, type LogKind } from "../../logs/kind";
import type { MongoLogQuery } from "../../mongo/types";
import { readEndpointDetail } from "../pm2Report";
import type { EndpointQuery, EndpointTimeline } from "../../pm2/types";
import { errorMessage } from "../../utils/errors";
import type { Bytes } from "../../wasm/core";
import { tell } from "../../workers/rpc";
import { startParser } from "../browser/parsers";
import type {
  Filters,
  ImportOptions,
  ImportSummary,
  LogEngine,
  LogSource,
  Reports,
} from "../engine";
import { readReport } from "../reports";
import { invoke, onProgress } from "./host";

/** Where a large answer is fetched from, as the window's thread would have to copy a message. */
type Payload = { url: string };

/** `Report` in `desktop/src/import.rs`. */
type ImportReport = Record<LogKind, Payload | null> &
  ImportSummary & { files: (LogFile & { kind: LogKind })[] };

/** `CANCELLED` in `desktop/src/import.rs`. */
const CANCELLED = "The import was cancelled";

async function read({ url }: Payload): Promise<Bytes> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`The report could not be fetched: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

/** Asks for something that Rust answers with JSON text. */
const askJson = async (command: string, args: object) =>
  JSON.parse(await invoke<string>(command, args));

/** Parses in the desktop program (`desktop/src/commands.rs`), which has the loaded logs. */
export class DesktopEngine implements LogEngine {
  #onProgress: (percent: number) => void = () => {};

  constructor() {
    onProgress((percent) => this.#onProgress(percent));
  }

  importFiles(paths: LogSource[], options: ImportOptions) {
    const { append, filters, unknownKind } = options;
    return this.#import(options, "import_files", { paths, append, filters, unknownKind });
  }

  importText(kind: LogKind, text: string, options: ImportOptions) {
    const { onReport, filters } = options;
    const fileless: ImportOptions = { ...options, onReport: (own, it) => onReport(own, it, []) };
    return this.#import(fileless, "import_text", { kind, text, filters });
  }

  cancel(): void {
    tell(invoke("cancel_import"));
  }

  clear(kind: LogKind): void {
    tell(invoke("clear", { kind }));
  }

  async report<Kind extends LogKind>(kind: Kind, filters: Filters[Kind]): Promise<Reports[Kind]> {
    const payload = await invoke<Payload>(`${kind}_report`, { filters });
    return readReport(kind, await read(payload));
  }

  endpointTimeline(query: EndpointQuery) {
    return invoke<EndpointTimeline>("pm2_endpoint_timeline", { query });
  }

  async endpointDetail(query: EndpointQuery) {
    return readEndpointDetail(await read(await invoke<Payload>("pm2_endpoint_detail", { query })));
  }

  mongoDetail(filters: Filters["mongo"], kind: string, key: string) {
    return askJson("mongo_detail", { filters, kind, key });
  }

  mongoUserLog(filters: Filters["mongo"], query: MongoLogQuery) {
    return askJson("mongo_user_log", { filters, query });
  }

  mongoLogLine(kind: "query" | "event", index: number) {
    return askJson("mongo_log_line", { kind, index });
  }

  async warmUp<Kind extends LogKind>(kind: Kind, filters: Filters[Kind]): Promise<Reports[Kind]> {
    // The browser's parser can report on a made-up log, and is needed for nothing else here.
    const parser = startParser(kind);
    const report = await parser.call.sample(JSON.stringify(filters));
    parser.end();
    return readReport(kind, report);
  }

  async #import(
    options: ImportOptions,
    command: string,
    args: object,
  ): Promise<ImportSummary | undefined> {
    const startedAt = performance.now();
    this.#onProgress = options.onProgress;
    let answer: ImportReport;
    try {
      answer = await invoke<ImportReport>(command, args);
    } catch (error) {
      if (errorMessage(error) === CANCELLED) return undefined;
      throw error;
    }
    const answeredAt = performance.now();
    const show = async <Kind extends LogKind>(kind: Kind) => {
      const payload = answer[kind];
      if (!payload) return;
      const report = readReport(kind, await read(payload));
      const files = answer.files.filter((file) => file.kind === kind);
      options.onReport(
        kind,
        report,
        files.map(({ name, size }) => ({ name, size })),
      );
    };
    await Promise.all(LOG_KINDS.map((kind) => show(kind)));
    // Shown in the browser's performance tools, and read by `scripts/bench`.
    performance.measure("import: Rust and transfer", { start: startedAt, end: answeredAt });
    performance.measure("import: reports", { start: answeredAt });
    return answer;
  }
}
