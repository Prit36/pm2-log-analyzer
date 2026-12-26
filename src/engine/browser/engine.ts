import { LOG_KINDS, type LogKind } from "../../logs/kind";
import { tell } from "../../workers/rpc";
import type {
  Filters,
  ImportOptions,
  ImportSummary,
  LogEngine,
  LogSource,
  Reports,
} from "../engine";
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
  /** The contents of the loaded logs by the parser that has them, for comparing an append. */
  readonly #loaded = new WeakMap<object, LogContent[]>();
  /** How often the logs of a kind were cleared. */
  readonly #clears: Record<LogKind, number> = { pm2: 0, mongo: 0, nginx: 0 };
  #lastImport = 0;
  #running: FileImport | undefined;

  async importFiles(sources: LogSource[], options: ImportOptions) {
    const files = sources.filter((source) => source instanceof File);
    return this.#import(options, (run) => run.files(files));
  }

  async importText(kind: LogKind, text: string, options: ImportOptions) {
    const { onReport } = options;
    const fileless: ImportOptions = { ...options, onReport: (own, it) => onReport(own, it, []) };
    return this.#import(fileless, (run) => run.log(kind, new File([text], "Pasted text")));
  }

  cancel(): void {
    this.#lastImport++;
    this.#running?.cancel();
    this.#running = undefined;
  }

  clear(kind: LogKind): void {
    this.cancel();
    this.#clears[kind]++;
    const parser = parserOf(kind);
    this.#loaded.delete(parser);
    tell(parser.call.clear());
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

  /** Retries failed decodes without the damaged entries. Each retry excludes at least one more task. */
  async #import(
    options: ImportOptions,
    read: (run: FileImport) => ReturnType<FileImport["files"]>,
  ): Promise<ImportSummary | undefined> {
    const startedAt = performance.now();
    const excluded = new Set<string>();
    const unread: ImportSummary["unread"] = [];
    for (;;) {
      const run = await this.#start(options, excluded);
      const found = run && (await read(run));
      if (!found || run !== this.#running) return undefined;
      const known = new Set(unread.map(({ name }) => name));
      unread.push(...found.unread.filter(({ name }) => !known.has(name)));
      if (run.failed.size === 0) {
        return { unread, alreadyIn: found.alreadyIn, wallMs: performance.now() - startedAt };
      }
      for (const place of run.failed) excluded.add(place);
    }
  }

  async #start(options: ImportOptions, excluded: Set<string>): Promise<FileImport | undefined> {
    this.cancel();
    const number = this.#lastImport;
    const { FileImport } = await importCode();
    if (number !== this.#lastImport) return undefined;
    const contentsOf = (kind: LogKind) => this.#loaded.get(parserOf(kind)) ?? [];
    const loaded = LOG_KINDS.flatMap((kind) =>
      contentsOf(kind).map((content): [LogKind, LogContent] => [kind, content]),
    );
    const { append, onLogsLost } = options;
    const clears = { ...this.#clears };
    const onLoaded = (kind: LogKind, contents: LogContent[]) => {
      if (clears[kind] !== this.#clears[kind]) return;
      const parser = parserOf(kind);
      this.#loaded.set(parser, append ? [...contentsOf(kind), ...contents] : contents);
      parser.onFailure = () => {
        // A clear may already have forgotten this parser's logs.
        if (this.#loaded.delete(parser)) onLogsLost(kind);
      };
    };
    return (this.#running = new FileImport(options, append ? loaded : [], excluded, onLoaded));
  }
}
