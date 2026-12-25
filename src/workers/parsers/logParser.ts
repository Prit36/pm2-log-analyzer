import type { LogKind } from "../../logs/kind";
import { compareOrder, type LogOrder } from "../../logs/logOrder";
import type { Bytes, Core, WasmCore } from "../../wasm/core";
import { freeBuffer } from "../freeBuffer";
import { notify, serve, transfer } from "../rpc";
import { cutFile, LineCutter, type Lines } from "./lineCutter";
import { sampleLog } from "./sampleLogs";
import type { Question } from "./shard";
import { type Member, ShardPool } from "./shardPool";

const CORES = navigator.hardwareConcurrency || 4;
/** Up to this size, an import is done before another thread has started. */
const SMALL_IMPORT = 8 * 1024 * 1024;
/** Smaller parts of a file are not worth another thread. */
const MIN_FILE_PART = 2 * 1024 * 1024;
const WARM_UP_MS = 250;

/** What has to be known about a log besides the lines that the shards have. */
export type LogContent = {
  /** Adds the next result. */
  add(result: Bytes): void;
  free(): void;
};

/** Keeps the results, for reports that read them one after the other. */
export class PartResults implements LogContent {
  readonly list: Bytes[] = [];

  add(result: Bytes): void {
    this.list.push(result);
  }

  free(): void {}
}

/** A log of the running import. */
type Log<Content> = {
  order: LogOrder;
  content: Content;
  /** Stretches so far. */
  stretches: number;
  /** Results of stretches before which others are missing. */
  early: Map<number, Bytes>;
  /** The stretch whose result comes next. */
  next: number;
};

/** Parts of a log that follow each other, which one shard parses into one result. */
type Stretch = {
  id: number;
  /** Its place in the log. */
  index: number;
  bytes: number;
  /** The shard, once it has the first part. */
  member?: Member | undefined;
};

/** A log that arrives in chunks. */
type Stream<Content> = {
  log: Log<Content>;
  cutter: LineCutter;
  /** Gets the next part. */
  stretch: Stretch | undefined;
  /** Gets the buffers of chunks back. */
  recycle: MessagePort | undefined;
};

/** A part that no shard has yet. */
type Waiting<Content> = {
  log: Log<Content>;
  stretch: Stretch;
  part: Lines[];
  /** Whether the stretch ends with it. */
  isLast: boolean;
  recycle: MessagePort | undefined;
};

type Import<Content> = {
  append: boolean;
  filters: string;
  /** The loaded shards, or new ones that take their place. */
  pool: ShardPool;
  logs: Set<Log<Content>>;
  streams: Map<number, Stream<Content>>;
  queue: Waiting<Content>[];
  expectedBytes: number;
  bytes: number;
  /** What `parsed` waits for: parts, files that are being cut, and `finish`. */
  open: number;
  parsed: PromiseWithResolvers<void>;
};

/**
 * Parses the logs of one kind in several threads and reports on them. The page calls it from
 * its own thread; `notify` tells the page how many bytes of files were parsed.
 *
 * An import takes the place of the loaded logs, or is added to them, only in `finish`: until
 * then reports are on the logs from before, and `cancel` leaves those as they are.
 */
export abstract class LogParser<Content extends LogContent> {
  protected readonly module: WebAssembly.Module;
  readonly #kind: LogKind;
  #pool: ShardPool;
  #import: Import<Content> | undefined;
  /** How often the loaded logs changed. */
  #changes = 0;
  #lastStretch = 0;

  constructor(kind: LogKind, module: WebAssembly.Module) {
    this.#kind = kind;
    this.module = module;
    this.#pool = this.#newPool();
  }

  /** A parser without logs. */
  protected abstract another(): LogParser<Content>;

  protected abstract newContent(): Content;

  /** Loads logs next to those that are loaded. */
  protected abstract load(logs: Content[], overviews: Bytes[]): void;

  /** Forgets the loaded logs. */
  protected abstract unload(): void;

  /** The report on the loaded logs, as its core wrote it. */
  protected abstract makeReport(filters: string): Promise<Bytes>;

  /** The report on the loaded logs, as `src/engine/reports.ts` reads it. */
  async report(filters: string): Promise<Bytes> {
    const report = await this.makeReport(filters);
    return transfer(report, [report.buffer]);
  }

  /** How many threads parse an import of this size. */
  protected threadsFor(_bytes: number): number {
    // More would not make a report faster, as each of them has to answer for its lines.
    return Math.min(4, CORES);
  }

  /** Whether the shards keep the lines, or give everything away with the results. */
  protected readonly shardsKeepLines: boolean = true;

  /** How much of a log that arrives in chunks makes one result. By default each part does. */
  protected readonly stretchBytes: number = 0;

  /** Starts an import. */
  begin(append: boolean, filters: string): void {
    this.cancel();
    const run: Import<Content> = {
      append,
      filters,
      pool: append || this.#pool.isEmpty ? this.#pool : this.#newPool(),
      logs: new Set(),
      streams: new Map(),
      queue: [],
      expectedBytes: 0,
      bytes: 0,
      open: 1,
      parsed: Promise.withResolvers(),
    };
    // Whoever calls `finish` learns of it.
    run.parsed.promise.catch(() => {});
    this.#import = run;
  }

  /** Learns early of logs with so many bytes, so that threads can start. */
  expect(bytes: number): void {
    const run = this.#import;
    if (!run) return;
    run.expectedBytes += bytes;
    this.#parseNext(run);
  }

  /** Adds a file. */
  async file(order: LogOrder, file: File): Promise<void> {
    const run = this.#import;
    if (!run) return;
    const log = this.#newLog(run, order);
    run.bytes += file.size;
    const threads = this.#threads(run);
    if (threads === 1) {
      this.#addAlone(run, log, [{ source: file, start: 0, end: file.size }]);
      return;
    }
    run.open++;
    try {
      // More parts than threads would only cost time, 1 ms or so for each.
      const parts = await cutFile(file, Math.min(threads, Math.ceil(file.size / MIN_FILE_PART)));
      if (this.#import !== run) return;
      for (const part of parts) this.#addAlone(run, log, [part]);
      this.#close(run);
    } catch (error) {
      run.parsed.reject(error);
    }
  }

  /** Adds a log whose bytes come with `chunk`. `recycle` gets their buffers back. */
  open(id: number, order: LogOrder, recycle?: MessagePort): void {
    const run = this.#import;
    if (!run) return;
    const log = this.#newLog(run, order);
    run.streams.set(id, { log, cutter: new LineCutter(), stretch: undefined, recycle });
  }

  /** The next bytes of an open log, in a buffer to keep. */
  chunk(id: number, buffer: ArrayBuffer): void {
    const run = this.#import;
    const stream = run?.streams.get(id);
    if (!run || !stream) return;
    run.bytes += buffer.byteLength;
    for (const part of stream.cutter.push(buffer)) this.#addNext(run, stream, part);
  }

  /**
   * Ends an open log. One that `failed` to decode is left out if that is still possible. Returns
   * whether it is part of the import.
   */
  close(id: number, failed: boolean): boolean {
    const run = this.#import;
    const stream = run?.streams.get(id);
    if (!run || !stream) return false;
    run.streams.delete(id);
    if (failed && !this.shardsKeepLines) {
      run.logs.delete(stream.log);
      return false;
    }
    const rest = stream.cutter.finish();
    // Without a rest, an empty part ends the stretch.
    if (stream.stretch || rest.length > 0) this.#addNext(run, stream, rest, true);
    return true;
  }

  /** Waits for all logs, loads them and reports. */
  async finish(filters: string): Promise<Bytes> {
    const run = this.#import;
    if (!run) throw new Error("There is no import to finish");
    if (this.#threads(run) === 1) run.pool.useThisThread(run.bytes, run.filters);
    this.#parseNext(run);
    this.#close(run);
    await run.parsed.promise;
    const overviews = await run.pool.overviews();
    // From here on nothing waits, so that no report sees one half of the change.
    if (this.#import !== run) throw new Error("The import was cancelled");
    this.#import = undefined;
    this.#changes++;
    if (!run.append) this.unload();
    const logs = [...run.logs].toSorted((a, b) => compareOrder(a.order, b.order));
    this.load(
      logs.map(({ content }) => content),
      overviews,
    );
    if (this.shardsKeepLines) run.pool.commit();
    this.#usePool(this.shardsKeepLines ? run.pool : this.#newPool());
    return this.report(filters);
  }

  /** Stops the running import and forgets its logs. */
  cancel(): void {
    const run = this.#import;
    if (!run) return;
    this.#import = undefined;
    run.parsed.reject(new Error("The import was cancelled"));
    if (run.pool === this.#pool) run.pool.discard();
    else run.pool.end();
    for (const { content } of run.logs) content.free();
  }

  /** Forgets all logs, also those of the running import. */
  clear(): void {
    this.cancel();
    this.#changes++;
    this.#usePool(this.#newPool());
    this.unload();
  }

  /** The report on a made-up log. */
  sample(filters: string): Promise<Bytes> {
    return this.#sample(filters, sampleLog(this.#kind));
  }

  async #sample(filters: string, log: Bytes): Promise<Bytes> {
    const parser = this.another();
    parser.begin(false, filters);
    parser.open(0, []);
    parser.chunk(0, log.buffer);
    parser.close(0, false);
    const report = await parser.finish(filters);
    parser.clear();
    return report;
  }

  /**
   * Parses made-up logs for a while, or until an import comes. Browsers start out with slow code
   * and optimize what runs often, for all threads that share a Wasm module, so that the first
   * import is as fast as later ones.
   */
  async warmUp(filters: string): Promise<void> {
    if (this.#import || !this.#pool.isEmpty) return;
    // Start the first PM2 and MongoDB shards while idle. Opening them alongside the ZIP
    // decoders delays the first chunks. A small import still runs on this thread.
    if (CORES > 1 && this.#kind !== "nginx") this.#pool.prepare(this.threadsFor(SMALL_IMPORT));
    const log = sampleLog(this.#kind);
    const end = performance.now() + WARM_UP_MS;
    while (!this.#import && performance.now() < end) {
      await this.#sample(filters, log);
      // Lets calls of the page in.
      await new Promise((resolve) => setTimeout(resolve));
    }
  }

  /** What all engines with loaded lines answer. */
  protected async ask(question: Question, query: string): Promise<Bytes[]> {
    for (;;) {
      const changes = this.#changes;
      try {
        const answers = await this.#pool.ask(question, query);
        if (changes === this.#changes) return answers;
      } catch (error) {
        // The threads that were asked end when an import takes the place of their logs.
        if (changes === this.#changes) throw error;
      }
    }
  }

  #newPool() {
    return new ShardPool(this.#kind, this.module, notify);
  }

  #usePool(pool: ShardPool) {
    if (pool === this.#pool) return;
    this.#pool.end();
    this.#pool = pool;
  }

  #newLog(run: Import<Content>, order: LogOrder): Log<Content> {
    const content = this.newContent();
    const log = { order, content, stretches: 0, early: new Map(), next: 0 };
    run.logs.add(log);
    return log;
  }

  #threads({ bytes, expectedBytes }: Import<Content>): number {
    const size = Math.max(bytes, expectedBytes);
    return size > SMALL_IMPORT ? this.threadsFor(size) : 1;
  }

  #newStretch(log: Log<Content>): Stretch {
    return { id: ++this.#lastStretch, index: log.stretches++, bytes: 0 };
  }

  /** Adds a part that is a stretch of its own. */
  #addAlone(run: Import<Content>, log: Log<Content>, part: Lines[]) {
    const stretch = this.#newStretch(log);
    this.#add(run, { log, stretch, part, isLast: true, recycle: undefined });
  }

  /** Adds the next part of a log that arrives in chunks. */
  #addNext(run: Import<Content>, stream: Stream<Content>, part: Lines[], isEnd = false) {
    const { log, recycle } = stream;
    const stretch = (stream.stretch ??= this.#newStretch(log));
    for (const { start, end } of part) stretch.bytes += end - start;
    const isLast = isEnd || stretch.bytes >= this.stretchBytes;
    if (isLast) stream.stretch = undefined;
    this.#add(run, { log, stretch, part, isLast, recycle });
  }

  #add(run: Import<Content>, waiting: Waiting<Content>) {
    run.open++;
    run.queue.push(waiting);
    this.#parseNext(run);
  }

  #close(run: Import<Content>) {
    if (--run.open === 0) run.parsed.resolve();
  }

  /** Gives parts to the shards that can take one. */
  #parseNext(run: Import<Content>) {
    const threads = this.#threads(run);
    if (threads > 1)
      run.pool.useThreads(threads, Math.max(run.bytes, run.expectedBytes), run.filters);
    const { queue } = run;
    run.queue = [];
    for (const waiting of queue) {
      const { stretch } = waiting;
      // The shard of a stretch gets all of it, however much that shard has to do.
      stretch.member ??= run.pool.next();
      if (stretch.member) void this.#parse(run, stretch.member, waiting);
      else run.queue.push(waiting);
    }
  }

  async #parse(
    run: Import<Content>,
    member: Member,
    { log, stretch, part, isLast, recycle }: Waiting<Content>,
  ) {
    try {
      const { result, buffers } = await run.pool.parse(member, stretch.id, part, isLast);
      if (this.#import !== run) return;
      for (const buffer of buffers) {
        if (recycle) recycle.postMessage(buffer, [buffer]);
        else freeBuffer(buffer);
      }
      if (result) this.#addResult(log, stretch, result);
      this.#close(run);
      this.#parseNext(run);
    } catch (error) {
      run.parsed.reject(error);
    }
  }

  /** Passes results on in the order of the log. */
  #addResult(log: Log<Content>, { index }: Stretch, result: Bytes) {
    log.early.set(index, result);
    for (let next = log.early.get(log.next); next; next = log.early.get(log.next)) {
      log.early.delete(log.next++);
      log.content.add(next);
    }
  }
}

/** Lets the page use a parser, as soon as its Wasm core is there. */
export function serveParser<T extends WasmCore>(
  core: Core<T>,
  create: (core: T, module: WebAssembly.Module) => LogParser<LogContent>,
): void {
  serve(
    Promise.all([core.open(), core.compile()]).then(([opened, module]) => create(opened, module)),
  );
}
