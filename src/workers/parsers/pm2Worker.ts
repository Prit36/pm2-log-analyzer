import type { Bytes } from "../../wasm/core";
import { type Pm2Core, pm2Core } from "../../wasm/pm2Core";
import { wireList } from "../../wasm/wireList";
import { transfer } from "../rpc";
import { LogParser, PartResults, serveParser } from "./logParser";

export class Pm2Parser extends LogParser<PartResults> {
  readonly #core: Pm2Core;
  #reporter;

  constructor(core: Pm2Core, module: WebAssembly.Module) {
    super("pm2", module);
    this.#core = core;
    this.#reporter = new core.Pm2Reporter();
  }

  // A few MiB can already hold over 100,000 distinct endpoints to group.
  protected override readonly smallImportBytes = 4 * 1024 * 1024;

  protected another(): Pm2Parser {
    return new Pm2Parser(this.#core, this.module);
  }

  protected newContent(): PartResults {
    return new PartResults();
  }

  protected load(logs: PartResults[], overviews: Bytes[]): void {
    this.#reporter.add(wireList(overviews), wireList(logs.flatMap(({ list }) => list)));
  }

  protected unload(): void {
    this.#reporter.free();
    this.#reporter = new this.#core.Pm2Reporter();
  }

  protected async makeReport(filters: string): Promise<Bytes> {
    return this.#reporter.report(wireList(await this.ask("endpoints", filters)), filters);
  }

  async endpointTimeline(query: string): Promise<string> {
    return this.#core.endpoint_timeline(wireList(await this.ask("endpoint_hours", query)));
  }

  async endpointDetail(query: string): Promise<Bytes> {
    const answers = await this.ask("endpoint_detail", query);
    const detail = this.#core.endpoint_detail(wireList(answers));
    return transfer(detail, [detail.buffer]);
  }
}

serveParser(pm2Core, (core, module) => new Pm2Parser(core, module));
