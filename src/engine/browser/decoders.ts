import { WorkerThread } from "../../workers/rpc";
import type { DecoderEvent } from "../../workers/decoders/decoderEvent";
import type { ChunkEvent, EntryDecoder } from "../../workers/decoders/entryWorker";
import EntryWorker from "../../workers/decoders/entryWorker.ts?worker";

export type EntryThread = WorkerThread<EntryDecoder, DecoderEvent | ChunkEvent>;

export const MAX_DECODERS = Math.min(Math.max(2, navigator.hardwareConcurrency || 2), 8);
const WARM_DECODERS = 2;
const CHECKSUM_THREADS = 4;

const startThread = (): EntryThread => new WorkerThread(new EntryWorker());

/** Threads that started before an import needs them. */
let warm: EntryThread[] = [];

export function warmUpDecoders(): void {
  while (warm.length < WARM_DECODERS) warm.push(startThread());
}

/** The threads that decode gzip files and the entries of ZIP files for one import. */
export class EntryDecoders {
  readonly #all = new Set<EntryThread>(warm);
  readonly #idle = [...this.#all];

  constructor() {
    warm = [];
  }

  /** How many more threads `take` can give. */
  get free(): number {
    return this.#idle.length + MAX_DECODERS - this.#all.size;
  }

  take(count: number): EntryThread[] {
    return Array.from({ length: count }, () => {
      const thread = this.#idle.pop() ?? startThread();
      this.#all.add(thread);
      return thread;
    });
  }

  /** Takes threads back that are done with their work. */
  give(threads: EntryThread[]): void {
    this.#idle.push(...threads);
  }

  /** Stops threads that failed, as some of a group may wait for the others forever. */
  drop(threads: EntryThread[]): void {
    for (const thread of threads) {
      thread.end();
      this.#all.delete(thread);
    }
  }

  /** Stops all threads. Their memory is several hundred megabytes. */
  end(): void {
    this.drop([...this.#all]);
  }
}

const checksumThreads = new Map<number, EntryThread>();
let nextThread = 0;
let runningChecksums = 0;

/** The CRC-32 of a file, from one of a few threads that end with the last file. */
export async function fileCrc32(file: Blob): Promise<number> {
  const slot = nextThread++ % CHECKSUM_THREADS;
  const thread = checksumThreads.get(slot) ?? startThread();
  checksumThreads.set(slot, thread);
  runningChecksums++;
  try {
    return await thread.call.crc32(file);
  } finally {
    if (--runningChecksums === 0) {
      for (const idle of checksumThreads.values()) idle.end();
      checksumThreads.clear();
    }
  }
}
