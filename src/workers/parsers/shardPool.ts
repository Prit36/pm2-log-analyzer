import type { LogKind } from "../../logs/kind";
import type { Bytes } from "../../wasm/core";
import { inOrder, type Remote, tell, transfer, WorkerThread } from "../rpc";
import type { Lines } from "./lineCutter";
import { type ParsedPart, type Question, Shard } from "./shard";
import ShardWorker from "./shardWorker.ts?worker";

/** Parts that a shard has at a time, so that it never waits for the next one. */
const PARTS_AHEAD = 2;

/** A shard, in this thread or in one of its own. */
type Member = {
  shard: Remote<Shard>;
  end: () => void;
  /** Parts it was given and did not finish yet. */
  parts: number;
  /** Bytes it was given so far. */
  bytes: number;
};

/** The shards that have the loaded lines of one kind of log. */
export class ShardPool {
  /** Whether no import was committed. */
  isEmpty = true;
  readonly #kind: LogKind;
  readonly #module: WebAssembly.Module;
  readonly #onRead: (bytes: number) => void;
  /** Parses what is done before another thread has started. */
  readonly #local: Member;
  readonly #threads: Member[] = [];
  /** The shards that take part in the running import. */
  #importing: Member[] = [];

  constructor(kind: LogKind, module: WebAssembly.Module, onRead: (bytes: number) => void) {
    this.#kind = kind;
    this.#module = module;
    this.#onRead = onRead;
    const shard = new Shard(onRead);
    this.#local = this.#member(inOrder(shard), () => shard.clear());
  }

  /** Lets `count` threads take part in an import of about so many bytes. */
  useThreads(count: number, bytes: number, filters: string): void {
    while (this.#importing.length < count) {
      const member = this.#threads[this.#importing.length] ?? this.#startThread();
      this.#begin(member, bytes / count, filters);
    }
  }

  /** Lets this thread parse the import, unless other ones do. */
  useThisThread(bytes: number, filters: string): void {
    if (this.#importing.length === 0) this.#begin(this.#local, bytes, filters);
  }

  /** A shard that can take the next part. */
  next(): Member | undefined {
    return this.#importing
      .filter((member) => member.parts < PARTS_AHEAD)
      .toSorted((a, b) => a.parts - b.parts || a.bytes - b.bytes)[0];
  }

  async parse(member: Member, part: Lines[]): Promise<ParsedPart> {
    const buffers = part.map(({ source }) => source).filter((it) => it instanceof ArrayBuffer);
    member.parts++;
    member.bytes += part.reduce((sum, { start, end }) => sum + end - start, 0);
    try {
      return await member.shard.parse(transfer(part, buffers));
    } finally {
      member.parts--;
    }
  }

  /** What every report needs of the running import. */
  async overviews(): Promise<Bytes[]> {
    const overviews = await Promise.all(this.#importing.map(({ shard }) => shard.overview()));
    return overviews.filter((overview) => overview !== null);
  }

  /** Keeps the lines of the import next to those that are loaded. */
  commit(): void {
    for (const { shard } of this.#importing) tell(shard.commit());
    this.#importing = [];
    this.isEmpty = false;
  }

  /** Forgets the lines of the import. */
  discard(): void {
    for (const { shard } of this.#importing) tell(shard.discard());
    this.#importing = [];
  }

  /** The answer of every engine with loaded lines. */
  async ask(question: Question, query: string): Promise<Bytes[]> {
    const members = this.isEmpty ? [] : [this.#local, ...this.#threads];
    const answers = await Promise.all(members.map(({ shard }) => shard.ask(question, query)));
    return answers.flat();
  }

  async heapBytes(): Promise<number> {
    const members = [this.#local, ...this.#threads];
    const sizes = await Promise.all(members.map(({ shard }) => shard.heapBytes()));
    return sizes.reduce((sum, size) => sum + size, 0);
  }

  /** Forgets every line and stops the threads. */
  end(): void {
    for (const member of [this.#local, ...this.#threads]) member.end();
  }

  #startThread(): Member {
    const thread = new WorkerThread<Shard, number>(new ShardWorker());
    thread.onEvent = this.#onRead;
    const member = this.#member(thread.call, () => thread.end());
    this.#threads.push(member);
    return member;
  }

  #member(shard: Remote<Shard>, end: () => void): Member {
    tell(shard.open(this.#kind, this.#module));
    return { shard, end, parts: 0, bytes: 0 };
  }

  #begin(member: Member, bytes: number, filters: string) {
    tell(member.shard.begin(bytes, filters));
    this.#importing.push(member);
  }
}
