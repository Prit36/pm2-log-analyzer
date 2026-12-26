import { tell, WorkerThread } from "../../workers/rpc";
import type { ArchiveDecoder, ArchiveEvent } from "../../workers/decoders/archiveWorker";
import ArchiveWorker from "../../workers/decoders/archiveWorker.ts?worker";
import type { DecoderEvent } from "../../workers/decoders/decoderEvent";
import type { ArchiveJob, Checksums } from "../../workers/decoders/extraction";

type ArchiveThread = WorkerThread<ArchiveDecoder, ArchiveEvent>;

const startThread = (): ArchiveThread => new WorkerThread(new ArchiveWorker());

/** A decoder that already compiled and ran its code, for the next archive. */
let warm: ArchiveThread | undefined;

export function warmUpArchives(): void {
  if (warm) return;
  warm = startThread();
  tell(warm.call.warmUp());
}

type Options = Omit<ArchiveJob, "members"> & {
  onEvent: (event: DecoderEvent) => void;
  /** Learns how much of the archive is decoded, from 0 to 1. */
  onProgress?: (share: number) => void;
  /** Stops the decoding, which then fails. */
  signal?: AbortSignal;
};

/** Decodes a RAR, 7z or TAR file, and tells what is in it while it does. */
export async function decodeArchive(options: Options): Promise<Checksums | undefined> {
  const { onEvent, onProgress, signal, ...job } = options;
  const threads: ArchiveThread[] = [];
  const shares: number[] = [];
  const stop = () => {
    for (const thread of threads) thread.end();
  };
  signal?.addEventListener("abort", stop);

  /** Decodes all of the archive, or some members of it. */
  const decode = async (members?: number[]): Promise<Checksums | undefined> => {
    const thread = warm ?? startThread();
    warm = undefined;
    const slot = threads.push(thread) - 1;
    const others: Promise<unknown>[] = [];
    thread.onEvent = (event) => {
      if (event.type === "progress") {
        shares[slot] = event.share;
        onProgress?.(shares.reduce((sum, share) => sum + share, 0));
      } else if (event.type === "split") {
        for (const group of event.groups) {
          const other = decode(group);
          // It may fail while this decoder still works, which is then in vain.
          other.catch(stop);
          others.push(other);
        }
      } else onEvent(event);
    };
    const checksums = await thread.call.extract({ ...job, members });
    await Promise.all(others);
    thread.end();
    return checksums;
  };

  try {
    signal?.throwIfAborted();
    return await decode();
  } finally {
    signal?.removeEventListener("abort", stop);
    stop();
  }
}
