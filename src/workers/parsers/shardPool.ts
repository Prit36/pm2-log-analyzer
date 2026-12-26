import type { LogKind } from "../../logs/kind";
import type { Bytes } from "../../wasm/core";
import { failWorker, inOrder, type Remote, tell, transfer, WorkerThread } from "../rpc";
import type { Lines } from "./lineCutter";
import { type ParsedPart, type Question, Shard } from "./shard";
import ShardWorker from "./shardWorker.ts?worker";

/** Parts that a shard has at a time, so that it never waits for the next one. */
const PARTS_AHEAD = 2;

/** A shard, in this thread or in one of its own. */
export type Member = {
  shard: Remote<Shard>;
  end: () => void;
  /** Parts it was given and did not finish yet. */
  parts: number;
  /** Bytes it was given so far. */
  bytes: number;
};

/** The shards that have the loaded lines of one kind of log. */
export class ShardPool {
  readonly #kind: LogKind;
  readonly #module: WebAssembly.Module;
  readonly #onRead: (bytes: number) => void;
  /** Parses what is done before another thread has started. */
  readonly #local: Member;
  readonly #threads: Member[] = [];
  /** Only shards that committed an import can have answers. */
  readonly #loaded = new Set<Member>();
  /** The shards that take part in the running import. */
  #importing: Member[] = [];

  constructor(kind: LogKind, module: WebAssembly.Module, onRead: (bytes: number) => void) {
    this.#kind = kind;
    this.#module = module;
    this.#onRead = onRead;
    const shard = new Shard(onRead);
    this.#local = this.#member(inOrder(shard), () => shard.clear());
  }

  /** Whether no import was committed. */
  get isEmpty(): boolean {
    return this.#loaded.size === 0;
  }

  /** Starts workers without giving them an import or changing the active shards. */
  prepare(count: number): void {
    while (this.#threads.length < count) this.#startThread();
  }

  /** Lets `count` threads take part in an import of about so many bytes. */
  useThreads(count: number, bytes: number, filters: string): void {
    if (this.#importing.length >= count) return;
    this.prepare(count);
    while (this.#importing.length < count) {
      const member = this.#threads[this.#importing.length]!;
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

  /** Has a shard parse a part of the stretch `id`, which the same shard gets all of. */
  async parse(member: Member, id: number, part: Lines[], isLast: boolean): Promise<ParsedPart> {
    const buffers = part.map(({ source }) => source).filter((it) => it instanceof ArrayBuffer);
    member.parts++;
    member.bytes += part.reduce((sum, { start, end }) => sum + end - start, 0);
    try {
      return await member.shard.parse(id, transfer(part, buffers), isLast);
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
    for (const member of this.#importing) {
      tell(member.shard.commit());
      this.#loaded.add(member);
    }
    this.#importing = [];
  }

  /** Forgets the lines of the import. */
  discard(): void {
    for (const { shard } of this.#importing) tell(shard.discard());
    this.#importing = [];
  }

  /** The answer of every engine with loaded lines. */
  async ask(question: Question, query: string): Promise<Bytes[]> {
    const members = [this.#local, ...this.#threads].filter((member) => this.#loaded.has(member));
    const answers = await Promise.all(members.map(({ shard }) => shard.ask(question, query)));
    return answers.flat();
  }

  /** Forgets every line and stops the threads. */
  end(): void {
    for (const member of [this.#local, ...this.#threads]) member.end();
  }

  #startThread(): void {
    const thread = new WorkerThread<Shard, number>(new ShardWorker());
    thread.onEvent = this.#onRead;
    const member = this.#member(thread.call, () => thread.end());
    thread.onFailure = () => {
      // A report needs every committed shard. A spare or uncommitted shard can
      // simply be replaced on the next import. Its pending calls already failed.
      if (this.#loaded.has(member)) return failWorker("A parser worker lost its logs");
      this.#threads.splice(this.#threads.indexOf(member), 1);
    };
    this.#threads.push(member);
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
