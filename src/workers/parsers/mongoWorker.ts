import type { Bytes } from "../../wasm/core";
import { type MongoCore, type MongoEngine, mongoCore } from "../../wasm/mongoCore";
import { LogParser, serveParser } from "./logParser";

const CORES = navigator.hardwareConcurrency || 4;

/** Has all lines in one engine of its own, so that a report sees repeated ones together. */
export class MongoParser extends LogParser<MongoEngine> {
  readonly #core: MongoCore;
  #engine: MongoEngine;

  protected override readonly shardsKeepLines = false;

  /** Results have all lines, and those of longer stretches are faster to write and to merge. */
  protected override readonly stretchBytes = 32 * 1024 * 1024;

  constructor(core: MongoCore, module: WebAssembly.Module) {
    super("mongo", module);
    this.#core = core;
    this.#engine = new core.MongoEngine();
  }

  protected another(): MongoParser {
    return new MongoParser(this.#core, this.module);
  }

  /** The shards are gone after the import, so more of them cost nothing later on. */
  protected override threadsFor(bytes: number): number {
    const count = Math.ceil(bytes / (100 * 1024 * 1024));
    return Math.min(Math.max(4, Math.min(count, 8)), CORES);
  }

  protected newContent(): MongoEngine {
    return new this.#core.MongoEngine();
  }

  protected load(logs: MongoEngine[]): void {
    for (const log of logs) this.#engine.merge(log);
  }

  protected unload(): void {
    this.#engine.free();
    this.#engine = new this.#core.MongoEngine();
  }

  protected async makeReport(filters: string): Promise<Bytes> {
    return this.#engine.report(filters);
  }

  detail(filters: string, kind: string, key: string): string {
    return this.#engine.detail(filters, kind, key);
  }

  userLog(filters: string, query: string): string {
    return this.#engine.user_log(filters, query);
  }

  logLine(kind: string, index: number): string {
    return this.#engine.log_line(kind, index);
  }
}

serveParser(mongoCore, (core, module) => new MongoParser(core, module));
