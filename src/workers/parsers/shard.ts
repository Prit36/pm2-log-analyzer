import type { LogKind } from "../../logs/kind";
import type { Bytes, WasmCore, WasmObject } from "../../wasm/core";
import { mongoCore } from "../../wasm/mongoCore";
import { type NginxEngine, nginxCore } from "../../wasm/nginxCore";
import { type Pm2Engine, pm2Core } from "../../wasm/pm2Core";
import { freeBuffer } from "../freeBuffer";
import { transfer } from "../rpc";
import type { Lines } from "./lineCutter";
import { readRange } from "./readRange";
import { feedAll } from "./wasmFeed";

/** What the engines of all kinds of logs have. */
type LogEngine = WasmObject & {
  feed(bytes: Uint8Array): void;
  end_part(): Bytes;
  expect?(bytes: number, filters: string): void;
  overview?(): Bytes;
};

type OpenCore = WasmCore & { newEngine: () => LogEngine };

const CORES: Record<LogKind, (module: WebAssembly.Module) => Promise<OpenCore>> = {
  async pm2(module) {
    const { memory, Pm2Engine } = await pm2Core.open(module);
    return { memory, newEngine: () => new Pm2Engine() };
  },
  async mongo(module) {
    const { memory, MongoEngine } = await mongoCore.open(module);
    return { memory, newEngine: () => new MongoEngine() };
  },
  async nginx(module) {
    const { memory, NginxEngine } = await nginxCore.open(module);
    return { memory, newEngine: () => new NginxEngine() };
  },
};

type QuestionTo<Engine> = {
  [Name in keyof Engine]: Engine[Name] extends (query: string) => Bytes ? Name : never;
}[keyof Engine];
/** What engines answer about their lines. */
export type Question = Exclude<QuestionTo<Pm2Engine> | QuestionTo<NginxEngine>, "overview">;

/** Files are read in chunks of about 64 KB; a message for each would only cost time. */
const PROGRESS_BYTES = 8 * 1024 * 1024;

/** What the engine returned for a part of a log, and the buffers it came in. */
export type ParsedPart = { result: Bytes; buffers: ArrayBuffer[] };

/** Parses parts of logs, and answers questions about the lines it has. */
export class Shard {
  readonly #onRead: (bytes: number) => void;
  /** Set by `open`, which is the first call. */
  #core!: OpenCore;
  #loaded: LogEngine[] = [];
  /** Has the lines of the running import. */
  #importing: LogEngine | undefined;

  /** `onRead` learns how many bytes were read from files and parsed. */
  constructor(onRead: (bytes: number) => void) {
    this.#onRead = onRead;
  }

  async open(kind: LogKind, module: WebAssembly.Module): Promise<void> {
    this.#core = await CORES[kind](module);
  }

  /** Starts an import with about so many bytes for this shard. */
  begin(bytes: number, filters: string): void {
    this.#importing = this.#core.newEngine();
    this.#importing.expect?.(bytes, filters);
  }

  /** Parses lines that follow each other. */
  async parse(part: Lines[]): Promise<ParsedPart> {
    const engine = this.#importing!;
    const buffers: ArrayBuffer[] = [];
    let read = 0;
    for (const { source, start, end } of part) {
      if (source instanceof ArrayBuffer) {
        feedAll(engine, new Uint8Array(source, start, end - start));
        buffers.push(source);
        continue;
      }
      for await (const bytes of readRange(source, start, end)) {
        feedAll(engine, bytes);
        read += bytes.length;
        // A view of a larger buffer does not own it.
        if (bytes.length === bytes.buffer.byteLength) freeBuffer(bytes.buffer);
        if (read < PROGRESS_BYTES) continue;
        this.#onRead(read);
        read = 0;
      }
    }
    if (read > 0) this.#onRead(read);
    const result = engine.end_part();
    return transfer({ result, buffers }, [result.buffer, ...buffers]);
  }

  /** What every report needs of the import, or null if there is no such thing. */
  overview(): Bytes | null {
    const overview = this.#importing!.overview?.();
    return overview ? transfer(overview, [overview.buffer]) : null;
  }

  /** Keeps the lines of the import. */
  commit(): void {
    this.#loaded.push(this.#importing!);
    this.#importing = undefined;
  }

  /** Forgets the lines of the import. */
  discard(): void {
    this.#importing?.free();
    this.#importing = undefined;
  }

  /** Forgets every line. */
  clear(): void {
    this.discard();
    for (const engine of this.#loaded) engine.free();
    this.#loaded = [];
  }

  /** The answer of every engine with loaded lines. */
  ask(question: Question, query: string): Bytes[] {
    const answers = this.#loaded.map((engine) =>
      // SAFETY: a parser only asks what the engines of its kind answer.
      (engine as unknown as Record<Question, (query: string) => Bytes>)[question](query),
    );
    return transfer(
      answers,
      answers.map(({ buffer }) => buffer),
    );
  }

  heapBytes(): number {
    return this.#core.memory.buffer.byteLength;
  }
}
