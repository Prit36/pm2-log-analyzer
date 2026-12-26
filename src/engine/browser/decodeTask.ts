import type { LogOrder } from "../../logs/logOrder";
import type { DecodedLog, DecoderEvent } from "../../workers/decoders/decoderEvent";
import { transfer } from "../../workers/rpc";
import { decodeArchive } from "./archives";
import { type ContentClaims, knownContent, type LogContent, unreadContent } from "./contentClaims";
import { type EntryThread, fileCrc32 } from "./decoders";
import type { LogStream } from "./kindImport";
import { inflateParallel } from "./parallelInflate";
import type { ArchiveTask, EntryTask, Place } from "./tasks";

/** What decoding needs of the import. */
export type Host = {
  claims: ContentClaims;
  signal: AbortSignal;
  /** Whether a copy is read instead of the log at this place. */
  isReplaced: (order: LogOrder) => boolean;
  /** Starts a log that comes in chunks. */
  openLog: (order: LogOrder, log: DecodedLog, content: LogContent) => LogStream;
  /** Adds the files in an archive that was in another one. */
  addArchive: (
    name: string,
    buffer: ArrayBuffer | File,
    place: Place,
    content: LogContent,
    verifyRawCrc32?: number,
  ) => Promise<void>;
};

/** Passes on what a decoder finds in a task. */
class Finds {
  readonly #task: Place;
  readonly #host: Host;
  readonly #streams = new Map<number, LogStream>();
  readonly #archives: Promise<void>[] = [];

  constructor(task: Place, host: Host) {
    this.#task = task;
    this.#host = host;
  }

  log(id: number, order: LogOrder, log: DecodedLog, content: LogContent): void {
    this.#streams.set(id, this.#host.openLog(order, log, content));
  }

  /** The bytes of a log, or its end. Those of a log that was not passed on are dropped. */
  bytes(event: Extract<DecoderEvent, { type: "chunk" | "end" }>): void {
    const stream = this.#streams.get(event.id);
    if (event.type === "chunk") stream?.chunk(event.buffer);
    else {
      stream?.end(event.size);
      this.#streams.delete(event.id);
    }
  }

  archive(
    order: LogOrder,
    { name, buffer }: Extract<DecoderEvent, { type: "archive" }>,
    content: LogContent,
    isNew: boolean | Promise<boolean> = true,
    verify?: Promise<void>,
    verifyRawCrc32?: number,
  ): void {
    const place = { order, depth: this.#task.depth + 1 };
    const source = buffer instanceof Blob ? new File([buffer], name) : buffer;
    const add = async () => {
      verify?.catch(() => {});
      const checks: Promise<unknown>[] = [];
      if (verify) checks.push(verify);
      if (await isNew)
        checks.push(this.#host.addArchive(name, source, place, content, verifyRawCrc32));
      await Promise.all(checks);
    };
    this.#archives.push(add());
  }

  /** Waits until the files of all archives are added. */
  async settle(): Promise<void> {
    await Promise.all(this.#archives);
  }
}

/** The first piece of a decoder's input is small, so that it starts early. */
const HEAD_PIECE = 1024 * 1024;
const PIECE = 4 * 1024 * 1024;
const PIECES_AHEAD = 4;

/**
 * Delivers a file to a decoder in pieces, then null. Reading them in this thread leaves the
 * decoder only the decoding.
 */
function portTo(blob: Blob, signal: AbortSignal): MessagePort {
  const { port1, port2 } = new MessageChannel();
  const reads: Promise<ArrayBuffer>[] = [];
  let from = 0;
  const readMore = () => {
    while (reads.length < PIECES_AHEAD && from < blob.size) {
      const to = Math.min(blob.size, from + (from === 0 ? HEAD_PIECE : PIECE));
      reads.push(blob.slice(from, to).arrayBuffer());
      from = to;
    }
  };
  readMore();
  void (async () => {
    while (reads.length > 0 && !signal.aborted) {
      const piece = await reads.shift()!;
      readMore();
      port1.postMessage(piece, [piece]);
    }
  })()
    // A source that cannot be read ends early, which the decoder reports.
    .catch(() => {})
    .finally(() => port1.postMessage(null));
  return port2;
}

/** Decodes a gzip file or an entry of a ZIP file with one or more threads. */
export async function decodeEntryTask(
  task: EntryTask,
  threads: EntryThread[],
  host: Host,
  onProgress: (share: number) => void,
): Promise<void> {
  const { order, content, job } = task;
  const finds = new Finds(task, host);
  let decoded = 0;
  const onEvent = (event: DecoderEvent) => {
    if (event.type === "log") {
      task.holds = event.log.kind;
      finds.log(event.id, order, event.log, content);
    } else if (event.type === "archive") finds.archive(order, event, content);
    else {
      if (event.type === "chunk") onProgress((decoded += event.buffer.byteLength) / job.size);
      // This moves the buffer to the parser.
      finds.bytes(event);
    }
  };
  const decodeAlone = async () => {
    const thread = threads[0]!;
    thread.onEvent = (event) => {
      if (event.type !== "part") onEvent(event);
    };
    const bytes = task.bytes();
    const source = bytes instanceof Blob ? portTo(bytes, host.signal) : bytes;
    await thread.call.decode(transfer({ ...job, source }, [source]));
  };
  const decodeTogether = async () => {
    const bytes = task.bytes();
    const source = bytes instanceof Blob ? bytes : new Blob([bytes]);
    return inflateParallel(threads, { ...job, source }, onEvent);
  };
  if (threads.length === 1 || !(await decodeTogether())) await decodeAlone();
  await finds.settle();
}

/** Decodes a RAR, 7z or TAR file. */
export async function decodeArchiveTask(
  { file, order, depth }: ArchiveTask,
  threads: number,
  host: Host,
  onProgress: (share: number) => void,
): Promise<void> {
  const { claims, signal } = host;
  const finds = new Finds({ order, depth }, host);

  let checksums: Promise<Map<number, number>> | undefined;
  /** An entry without a stored CRC-32 gets it from another pass over the archive. */
  const contentOf = (id: number, size: number, crc32: number | undefined): LogContent =>
    crc32 !== undefined
      ? knownContent(crc32, size)
      : unreadContent([size], async () => {
          // Not stopped with the import: later ones are compared with its logs, too.
          checksums ??= decodeArchive({
            file,
            threads,
            pass: { checksums: true },
            onEvent() {},
          }).then((found) => new Map(found));
          const found = (await checksums).get(id);
          if (found === undefined) throw new Error(`No checksum for entry ${id}`);
          return knownContent(found, size);
        });

  // Logs of which only their CRC-32 can tell whether they are copies. Their chunks are dropped
  // rather than held, and those of the new ones are decoded again.
  const undecided: { id: number; content: LogContent; isNew: Promise<boolean> }[] = [];
  const onEvent = (event: DecoderEvent) => {
    if (event.type === "chunk" || event.type === "end") return finds.bytes(event);
    const { id } = event;
    const place = [...order, id];
    if (host.isReplaced(place)) return;
    if (event.type === "archive") {
      const size = event.buffer instanceof Blob ? event.buffer.size : event.buffer.byteLength;
      const content = contentOf(id, size, event.crc32);
      const expected = event.verifyCrc32;
      const isGzipBlob =
        event.buffer instanceof Blob &&
        expected !== undefined &&
        /\.gz$/i.test(event.name) &&
        !/\.tar\.gz$/i.test(event.name);
      // Gzip entries hash their raw bytes inline inside the decoder worker (zero extra reads/workers).
      const verify =
        !isGzipBlob && event.buffer instanceof Blob && expected !== undefined
          ? fileCrc32(event.buffer).then((actual) => {
              if (actual !== expected) {
                throw new Error(
                  `data CRC mismatch for ${event.name}: expected 0x${expected.toString(16).padStart(8, "0")}, got 0x${actual.toString(16).padStart(8, "0")}`,
                );
              }
            })
          : undefined;
      return finds.archive(
        place,
        event,
        content,
        // Defer claiming stored gzip blobs until gzipTask builds their [uncompressed, compressed] claim,
        // otherwise claiming `content` here makes the task collide with its own compressed size and
        // read the entire blob onto the main thread for member scanning.
        isGzipBlob ? true : claims.claim(content),
        verify,
        isGzipBlob ? expected : undefined,
      );
    }
    const content = contentOf(id, event.log.size, event.log.crc32);
    const isNew = claims.claim(content);
    if (isNew === true) finds.log(id, place, event.log, content);
    else if (isNew) undecided.push({ id, content, isNew });
  };

  await decodeArchive({ file, threads, signal, onEvent, onProgress });
  await finds.settle();
  const again = new Map<number, LogContent>();
  for (const { id, content, isNew } of undecided) if (await isNew) again.set(id, content);
  if (again.size > 0) {
    const pass = { only: [...again.keys()] };
    const onEventAgain = (event: DecoderEvent) => {
      if (event.type === "log") {
        finds.log(event.id, [...order, event.id], event.log, again.get(event.id)!);
      } else if (event.type !== "archive") finds.bytes(event);
    };
    await decodeArchive({ file, threads, signal, pass, onEvent: onEventAgain });
  }
}
