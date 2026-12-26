import type { Bytes } from "../../wasm/core";
import { type NginxCore, nginxCore } from "../../wasm/nginxCore";
import { wireList } from "../../wasm/wireList";
import { LogParser, PartResults, serveParser } from "./logParser";

export class NginxParser extends LogParser<PartResults> {
  readonly #core: NginxCore;
  /** The first unread lines of each part, in the order of the logs. */
  #unread: Bytes[] = [];

  constructor(core: NginxCore, module: WebAssembly.Module) {
    super("nginx", module);
    this.#core = core;
  }

  protected another(): NginxParser {
    return new NginxParser(this.#core, this.module);
  }

  protected newContent(): PartResults {
    return new PartResults();
  }

  protected load(logs: PartResults[]): void {
    this.#unread.push(...logs.flatMap(({ list }) => list));
  }

  protected unload(): void {
    this.#unread = [];
  }

  protected async makeReport(filters: string): Promise<Bytes> {
    const partials = await this.ask("partial", filters);
    return this.#core.report(wireList(partials), wireList(this.#unread), filters);
  }
}

serveParser(nginxCore, (core, module) => new NginxParser(core, module));
