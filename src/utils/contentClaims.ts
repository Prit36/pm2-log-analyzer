import ZipWorkerCtor from "../workers/zipExtractWorker.ts?worker";
import type { ZipWorkerMessage, ZipWorkerResponse } from "../workers/zipExtractWorker";

/** One source of log bytes, identified by the CRC-32 and size of those bytes. */
export type LogContent = {
  /** Every size the identity can have; only sources that share one are compared. */
  sizes: number[];
  /** Identity (`contentKey`), when it is known without reading the bytes. */
  key?: string | undefined;
  /** Works the identity out; called only when another source has the same size. */
  findKey?: () => Promise<string>;
};

export const contentKey = (crc32: number, size: number) => `${crc32}:${size}`;

/** A content that cannot be read is null, which matches nothing. */
const resolvedKeys = new WeakMap<LogContent, Promise<string | null>>();

function resolveKey(content: LogContent): Promise<string | null> {
  const known = resolvedKeys.get(content);
  if (known) return known;
  const found: Promise<string | null> =
    content.key !== undefined || !content.findKey
      ? Promise.resolve(content.key ?? null)
      : content.findKey().catch(() => null);
  resolvedKeys.set(content, found);
  return found;
}

export type ContentClaims = {
  /** Registers content that is already loaded. */
  add: (content: LogContent) => void;
  /**
   * Registers content and tells whether it is the first with its bytes. The answer is
   * immediate unless the size matches content whose CRC-32 still has to be computed.
   */
  claim: (content: LogContent) => boolean | Promise<boolean>;
};

export function createContentClaims(): ContentClaims {
  const bySize = new Map<number, LogContent[]>();

  /** Registers `content` and returns the earlier ones that could have the same bytes. */
  const register = (content: LogContent): LogContent[] => {
    const earlier = new Set<LogContent>();
    for (const size of new Set(content.sizes)) {
      const sameSize = bySize.get(size) ?? [];
      for (const other of sameSize) earlier.add(other);
      bySize.set(size, [...sameSize, content]);
    }
    return [...earlier];
  };

  return {
    add: register,
    claim: (content) => {
      const earlier = register(content);
      if (earlier.length === 0) return true;
      if (content.key !== undefined) {
        if (earlier.some((other) => other.key === content.key)) return false;
        if (earlier.every((other) => other.key !== undefined)) return true;
      }
      return Promise.all([content, ...earlier].map(resolveKey)).then(
        ([key, ...others]) => key === null || !others.includes(key!),
      );
    },
  };
}

const CHECKSUM_WORKERS = 4;
const workers = new Map<number, Worker>();
const slots = Array.from({ length: CHECKSUM_WORKERS }, () => Promise.resolve());
let nextSlot = 0;
let activeJobs = 0;

function runChecksum(worker: Worker, file: Blob): Promise<number> {
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<ZipWorkerResponse>) => {
      if (data.type === "CHECKSUM") resolve(data.payload.crc32);
      else if (data.type === "ERROR") reject(new Error(data.payload.message));
    };
    worker.onerror = (error) => reject(new Error(error.message || "Checksum worker error"));
    worker.postMessage({ type: "CHECKSUM", payload: { file } } satisfies ZipWorkerMessage);
  });
}

/** CRC-32 of a file, read in pieces by one of a few workers that end with the last job. */
export function fileCrc32(file: Blob): Promise<number> {
  const slot = nextSlot++ % CHECKSUM_WORKERS;
  activeJobs++;
  const job = slots[slot]!.then(() => {
    const worker = workers.get(slot) ?? new ZipWorkerCtor();
    workers.set(slot, worker);
    return runChecksum(worker, file);
  });
  slots[slot] = job
    .then(
      () => {},
      () => {},
    )
    .then(() => {
      if (--activeJobs > 0) return;
      for (const worker of workers.values()) worker.terminate();
      workers.clear();
    });
  return job;
}
