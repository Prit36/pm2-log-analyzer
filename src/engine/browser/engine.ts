import { LOG_KINDS, type LogKind } from "../../logs/kind";
import { tell } from "../../workers/rpc";
import type { Filters, ImportOptions, LogEngine, LogSource, Reports } from "../engine";
import { readEndpointDetail } from "../pm2Report";
import { readReport } from "../reports";
import { warmUpArchives } from "./archives";
import type { LogContent } from "./contentClaims";
import { warmUpDecoders } from "./decoders";
import type { FileImport } from "./import";
import { parserOf } from "./parsers";

/** The code for imports, which the page does not wait for when it opens. */
const importCode = () => import("./import");

/** Parses in Web Workers, one for each kind of log and those it starts. */
export class BrowserEngine implements LogEngine {
  /** The contents of the loaded logs, which stand for them when an append is compared. */
  readonly #loaded: Record<LogKind, LogContent[]> = { pm2: [], mongo: [], nginx: [] };
  /** How often the logs of a kind were cleared. */
  readonly #clears: Record<LogKind, number> = { pm2: 0, mongo: 0, nginx: 0 };
  #lastImport = 0;
  #running: FileImport | undefined;

  async importFiles(sources: LogSource[], options: ImportOptions) {
    const files = sources.filter((source) => source instanceof File);
    return (await this.#start(options))?.files(files);
  }

  async importText(kind: LogKind, text: string, options: ImportOptions) {
    const { onReport } = options;
    const fileless: ImportOptions = { ...options, onReport: (own, it) => onReport(own, it, []) };
    return (await this.#start(fileless))?.log(kind, new File([text], "Pasted text"));
  }

  cancel(): void {
    this.#lastImport++;
    this.#running?.cancel();
    this.#running = undefined;
  }

  clear(kind: LogKind): void {
    this.cancel();
    this.#clears[kind]++;
    this.#loaded[kind] = [];
    tell(parserOf(kind).call.clear());
  }

  async report<Kind extends LogKind>(kind: Kind, filters: Filters[Kind]): Promise<Reports[Kind]> {
    return readReport(kind, await parserOf(kind).call.report(JSON.stringify(filters)));
  }

  async endpointTimeline(query: Parameters<LogEngine["endpointTimeline"]>[0]) {
    return JSON.parse(await parserOf("pm2").call.endpointTimeline(JSON.stringify(query)));
  }

  async endpointDetail(query: Parameters<LogEngine["endpointDetail"]>[0]) {
    return readEndpointDetail(await parserOf("pm2").call.endpointDetail(JSON.stringify(query)));
  }

  async mongoDetail(filters: Filters["mongo"], kind: string, key: string) {
    return JSON.parse(await parserOf("mongo").call.detail(JSON.stringify(filters), kind, key));
  }

  async mongoUserLog(filters: Filters["mongo"], query: Parameters<LogEngine["mongoUserLog"]>[1]) {
    const { call } = parserOf("mongo");
    return JSON.parse(await call.userLog(JSON.stringify(filters), JSON.stringify(query)));
  }

  async mongoLogLine(kind: "query" | "event", index: number) {
    return JSON.parse(await parserOf("mongo").call.logLine(kind, index));
  }

  async warmUp<Kind extends LogKind>(kind: Kind, filters: Filters[Kind]): Promise<Reports[Kind]> {
    void importCode();
    warmUpDecoders();
    warmUpArchives();
    const { call } = parserOf(kind);
    const text = JSON.stringify(filters);
    const report = await call.sample(text);
    tell(call.warmUp(text));
    return readReport(kind, report);
  }

  async #start(options: ImportOptions): Promise<FileImport | undefined> {
    this.cancel();
    const number = this.#lastImport;
    const { FileImport } = await importCode();
    if (number !== this.#lastImport) return undefined;
    const { append } = options;
    const clears = { ...this.#clears };
    const loaded = LOG_KINDS.flatMap((kind) =>
      this.#loaded[kind].map((content): [LogKind, LogContent] => [kind, content]),
    );
    return (this.#running = new FileImport(options, append ? loaded : [], (kind, contents) => {
      if (clears[kind] !== this.#clears[kind]) return;
      this.#loaded[kind] = append ? [...this.#loaded[kind], ...contents] : contents;
    }));
  }
}
