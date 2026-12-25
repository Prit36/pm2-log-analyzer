import { archiveSuffix, isArchiveName } from "../../logs/archives";
import { HEAD_BYTES, isIgnoredFile, LOG_KINDS, logKind, type LogKind } from "../../logs/kind";
import type { LogOrder } from "../../logs/logOrder";
import { errorMessage } from "../../utils/errors";
import { tell } from "../../workers/rpc";
import type { ImportOptions, ImportSummary } from "../engine";
import { ContentClaims, fileContent, type LogContent } from "./contentClaims";
import { decodeArchiveTask, decodeEntryTask, type Host } from "./decodeTask";
import { EntryDecoders, MAX_DECODERS } from "./decoders";
import { KindImport } from "./kindImport";
import { splitsWell } from "./parallelInflate";
import { parserOf } from "./parsers";
import { Progress } from "./progress";
import {
  type EntryTask,
  isArchiveFile,
  listArchive,
  mayBeLog,
  type Place,
  type Source,
  type Task,
} from "./tasks";

const MAX_ARCHIVE_DEPTH = 8;
// Leave CPU time for the parsers that run alongside a split deflate stream.
const MAX_THREADS_PER_ENTRY = 6;

type Found = Omit<ImportSummary, "wallMs">;

/** One import of files. */
export class FileImport {
  readonly #options: ImportOptions;
  readonly #abort = new AbortController();
  readonly #claims: ContentClaims;
  readonly #kinds: Record<LogKind, KindImport>;
  readonly #progress: Progress;
  readonly #decoders = new EntryDecoders();
  /** The logs of a kind are loaded once nothing in here can add to them. */
  readonly #sources = new Set<Source>();
  readonly #allDecoded = Promise.withResolvers<void>();
  readonly #loading = new Map<LogKind, Promise<number>>();
  /** What no decoder has yet, the largest first. */
  readonly #queue: Task[] = [];
  readonly #running = new Set<Task>();
  readonly #unread: ImportSummary["unread"] = [];
  /** Places of damaged logs that were read before; this import takes copies of them instead. */
  readonly #replaced: ReadonlySet<string>;
  /** Entries that could not be decoded, before it was known of which kind they are. */
  readonly #damaged: { order: LogOrder; content: LogContent }[] = [];
  /** Places of damaged logs that others were left out as copies of. A new import can read those. */
  readonly replaceable = new Set<string>();
  #threadsPerArchive = 1;

  /** What the decoders find in archives. */
  readonly #host: Host;

  /**
   * `loaded` are the logs that new ones are compared with, and `replaced` those from `replaceable`
   * of earlier imports of the same files. `onLoaded` learns of the new logs.
   */
  constructor(
    options: ImportOptions,
    loaded: [LogKind, LogContent][],
    replaced: ReadonlySet<string>,
    onLoaded: (kind: LogKind, contents: LogContent[]) => void,
  ) {
    this.#options = options;
    this.#replaced = replaced;
    this.#claims = new ContentClaims(loaded);
    this.#progress = new Progress((percent) => {
      if (!this.#abort.signal.aborted) options.onProgress(percent);
    });
    const kindImport = (kind: LogKind) =>
      new KindImport(kind, options, (contents) => onLoaded(kind, contents));
    this.#kinds = {
      pm2: kindImport("pm2"),
      mongo: kindImport("mongo"),
      nginx: kindImport("nginx"),
    };
    for (const kind of LOG_KINDS) {
      parserOf(kind).onEvent = (bytes) => this.#progress.advance(bytes);
    }
    this.#host = {
      claims: this.#claims,
      signal: this.#abort.signal,
      isReplaced: (order) => this.#replaced.has(String(order)),
      openLog: (order, log, content) => this.#kinds[log.kind].open(order, log, content),
      addArchive: async (name, buffer, place, content) => {
        if (place.depth >= MAX_ARCHIVE_DEPTH) return;
        this.#enqueue(await this.#newTasks(await this.#list(name, buffer, place, content)));
      },
    };
  }

  /** Stops the import, except for the kinds whose logs are loaded already. */
  cancel(): void {
    this.#abort.abort();
    this.#decoders.end();
    for (const kind of LOG_KINDS) this.#kinds[kind].cancel();
    this.#allDecoded.resolve();
  }

  /** Imports the logs in files. Gives `undefined` if the import was cancelled. */
  files(files: File[]): Promise<Found | undefined> {
    return this.#import(async () => {
      const found = await Promise.all(files.map((file) => this.#identify(file)));
      for (const [index, { file, kind }] of found.entries()) {
        if (kind !== "archive" && kind !== "skip") this.#addFile(kind, file, [0, index]);
      }
      await this.#addArchives(found.filter(({ kind }) => kind === "archive"));
    });
  }

  /** Imports one log of a known kind. */
  log(kind: LogKind, file: File): Promise<Found | undefined> {
    return this.#import(async () => this.#addFile(kind, file, [0]));
  }

  async #import(addSources: () => Promise<void>): Promise<Found | undefined> {
    const start: Source = {};
    this.#sources.add(start);
    await addSources();
    this.#remove(start);
    await this.#allDecoded.promise;
    this.#decoders.end();
    await this.#waitForReports();
    if (this.#abort.signal.aborted) return undefined;
    return { unread: this.#unread, alreadyIn: [...this.#claims.alreadyIn] };
  }

  /** What a chosen file is: from its first bytes, its name and, for archives, its type. */
  async #identify(file: File) {
    const { name } = file;
    if (!isArchiveFile(file) && !mayBeLog(file)) return { file, kind: "skip", name } as const;
    let head: Uint8Array;
    try {
      head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
    } catch (error) {
      this.#fail(name, error);
      return { file, kind: "skip", name } as const;
    }
    const suffix = archiveSuffix(head);
    if (suffix || isArchiveFile(file)) {
      const isNamed = !suffix || name.toLowerCase().endsWith(suffix);
      return { file, kind: "archive", name: isNamed ? name : name + suffix } as const;
    }
    const kind = isIgnoredFile(name) ? "skip" : logKind(name, head);
    return { file, kind: kind ?? this.#options.unknownKind, name } as const;
  }

  async #waitForReports() {
    for (const [kind, loading] of this.#loading) {
      try {
        await loading;
      } catch (error) {
        for (const name of this.#kinds[kind].names) this.#fail(name, error);
      }
    }
  }

  #fail(name: string, error: unknown) {
    this.#unread.push({ name, error: errorMessage(error) });
  }

  /** Ends a source, and loads the kinds that no other one can add to. */
  #remove(source: Source) {
    this.#sources.delete(source);
    if (this.#abort.signal.aborted) return;
    const left = [...this.#sources];
    for (const kind of LOG_KINDS) {
      const canGrow = left.some(({ holds }) => holds === undefined || holds === kind);
      if (canGrow || this.#loading.has(kind)) continue;
      const loading = this.#finish(this.#kinds[kind]);
      tell(loading);
      this.#loading.set(kind, loading);
    }
    if (left.length === 0) this.#allDecoded.resolve();
  }

  /** Loads the logs of a kind, unless a good copy of a damaged one was left out. */
  #finish(logs: KindImport): Promise<number> {
    const damaged = [...this.#damaged, ...logs.damaged];
    const copied = damaged.filter(({ content }) => this.#claims.hasCopy(content));
    if (copied.length === 0) return logs.finish();
    for (const { order } of copied) this.replaceable.add(String(order));
    logs.cancel();
    return Promise.resolve(0);
  }

  /** Adds a log that is no archive, unless it is a copy. */
  #addFile(kind: LogKind, file: File, order: LogOrder) {
    const content = fileContent(file);
    const add = () => this.#kinds[kind].addFile(order, file, content);
    this.#progress.expect(file.size);
    const isNew = this.#claims.claim(content);
    if (isNew === true) add();
    if (typeof isNew === "boolean") return;
    const source: Source = { holds: kind };
    this.#sources.add(source);
    void isNew.then((isFirst) => {
      if (isFirst) add();
      this.#remove(source);
    });
  }

  async #addArchives(archives: { name: string; file: File }[]) {
    const listed = await Promise.all(
      archives.map(({ name, file }, index) =>
        this.#list(name, file, { order: [1, index], depth: 0 }),
      ),
    );
    const tasks = await this.#newTasks(listed.flat());
    if (this.#abort.signal.aborted) return;
    this.#threadsPerArchive = Math.max(1, Math.floor(MAX_DECODERS / Math.max(1, tasks.length)));
    this.#enqueue(tasks);
  }

  /** What is in an archive. One that cannot be read holds nothing. */
  async #list(
    name: string,
    source: File | ArrayBuffer,
    place: Place,
    own?: LogContent,
  ): Promise<Task[]> {
    try {
      const { tasks, unread } = await listArchive(name, source, place, own);
      for (const entry of unread)
        this.#fail(entry, "The entry is encrypted or of an unknown format");
      return tasks;
    } catch (error) {
      this.#fail(name, error);
      return [];
    }
  }

  /** The tasks that are no copies of others. */
  async #newTasks(all: Task[]): Promise<Task[]> {
    const tasks = all.filter(({ order }) => !this.#host.isReplaced(order));
    const isNew = await Promise.all(
      tasks.map((task) => task.isNew ?? this.#claims.claim(task.content)),
    );
    return tasks.filter((_, index) => isNew[index]);
  }

  #enqueue(tasks: Task[]) {
    if (this.#abort.signal.aborted) return;
    for (const task of tasks) {
      this.#sources.add(task);
      const kind = LOG_KINDS.find((known) => known === task.kind);
      if (kind && task.type === "entry") this.#kinds[kind].expect(task.job.size);
    }
    this.#queue.push(...tasks);
    this.#queue.sort((a, b) => b.weight - a.weight);
    this.#startNext();
  }

  /** How many decoder threads could start now. Each archive has threads of its own. */
  get #freeThreads(): number {
    const archives = [...this.#running].filter(({ type }) => type === "archive");
    return this.#decoders.free - archives.length;
  }

  #startNext() {
    while (this.#queue.length > 0 && this.#freeThreads > 0) {
      const task = this.#queue.shift()!;
      void this.#decode(task);
    }
  }

  async #decode(task: Task) {
    const threads = task.type === "entry" ? this.#decoders.take(this.#threadsFor(task)) : [];
    this.#running.add(task);
    const onProgress = this.#progress.part(task.weight);
    try {
      if (task.type === "entry") await decodeEntryTask(task, threads, this.#host, onProgress);
      else {
        const count = this.#threadsPerArchive;
        await decodeArchiveTask(task, count, this.#host, onProgress);
      }
      this.#decoders.give(threads);
    } catch (error) {
      this.#decoders.drop(threads);
      this.#fail(task.name, error);
      if (!task.holds) this.#damaged.push(task);
    }
    this.#running.delete(task);
    onProgress(1);
    this.#startNext();
    this.#remove(task);
  }

  /**
   * How many of the free threads share a log, by its part of the compressed bytes that wait. Every
   * waiting task keeps one.
   */
  #threadsFor(task: EntryTask): number {
    const others = [...this.#queue, ...this.#running];
    // Logs in archives that are in others are already decoded side by side.
    if (task.depth > 0 && others.length > 0) return 1;
    // An import of MongoDB and other logs waits for the MongoDB parser, which needs the processor
    // time that sharing takes.
    const mongoLogs = [task, ...others].filter(({ kind }) => kind === "mongo");
    if (mongoLogs.length > 0 && mongoLogs.length <= others.length) return 1;
    if (task.job.format === "stored" || isArchiveName(task.job.name)) return 1;
    if (!splitsWell(task.weight, task.job.size)) return 1;
    const waiting = this.#queue.reduce((sum, { weight }) => sum + weight, 0);
    const free = this.#freeThreads;
    const share = Math.round((free * task.weight) / (task.weight + waiting));
    const count = Math.min(share, free - this.#queue.length, MAX_THREADS_PER_ENTRY);
    // Chunks cost about twice the work of a stream, so two threads would gain nothing.
    return count >= 3 ? count : 1;
  }
}
