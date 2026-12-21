import { rar_segment_padding, type RarExtractor } from "../wasm/pkg_rar/rar_core.js";
import type { RarSegmentJob, RarSegmentReply } from "./rarSegmentWorker";

declare const FileReaderSync: {
  new (): { readAsArrayBuffer: (file: Blob) => ArrayBuffer };
};

/** Packed bytes per segment: about six blocks, 4 to 15 MB of output. */
const SEGMENT_BYTES = 256 * 1024;
const READ_BYTES = 4 * 1024 * 1024;
/** Helpers refuse larger blocks, whose tapes would grow with them; this worker decodes those. */
const HELPER_BLOCK_BYTES = 128 * 1024;
/** Segments the helper holds: one decoding and one waiting. */
const PER_HELPER = 2;
/** Segments cut ahead of the one applied next. */
const AHEAD = PER_HELPER + 2;

type Segment = {
  buffer: ArrayBuffer;
  length: number;
  /** Left to this worker: it holds a block too large for a helper. */
  here: boolean;
  sent: boolean;
  tape?: [words: ArrayBuffer, literals: ArrayBuffer];
};

/** A worker that turns segments into tapes. One is enough: applying is the slower half. */
export type RarHelper = { worker: Worker; ready: boolean };

/** Starts a helper, which takes about 70 ms, so it can start while the archive opens. */
export function startRarHelper(module: WebAssembly.Module): RarHelper {
  const helper: RarHelper = {
    worker: new Worker(new URL("./rarSegmentWorker.ts", import.meta.url), { type: "module" }),
    ready: false,
  };
  // Its first message says it is ready; one that fails to start is not used.
  helper.worker.onmessage = () => (helper.ready = true);
  helper.worker.onerror = () => (helper.ready = false);
  helper.worker.postMessage({ module });
  return helper;
}

const turnChannel = new MessageChannel();
const turns: (() => void)[] = [];
turnChannel.port1.onmessage = () => turns.shift()?.();

/** Resolves in a later task, after the helpers' replies that already arrived. */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    turns.push(resolve);
    turnChannel.port2.postMessage(null);
  });
}

/**
 * Decodes one RAR5 member with a helper worker. RAR5 blocks start at byte boundaries with
 * their sizes in their headers, so this worker cuts the packed data into segments of
 * whole blocks; the helper turns segments into operation tapes, and this worker applies
 * the tapes in order to the member's dictionary, which is the only part that needs every
 * earlier byte. A segment the helper has not taken is decoded here directly, so this
 * worker never waits while the helper starts.
 *
 * `range` is `RarExtractor.split_range`; `write` gets the output like `extract`'s callback.
 */
export async function decodeRarSegments(
  file: File,
  extractor: RarExtractor,
  helper: RarHelper,
  index: number,
  range: ArrayLike<number>,
  write: (pointer: number, length: number) => void,
): Promise<void> {
  const [offset, packed, version] = [range[0]!, range[1]!, range[2]!];
  const padding = rar_segment_padding();
  const reader = new FileReaderSync();
  // Packed bytes from `dataStart` (relative to the member's data), read as needed.
  let data = new Uint8Array(0);
  let dataStart = 0;
  let scan = 0;
  let ended = false;
  const need = (start: number, end: number) => {
    const have = dataStart + data.length;
    if (end <= have) return;
    const until = Math.min(packed, Math.max(end, have + READ_BYTES));
    const chunk = new Uint8Array(
      reader.readAsArrayBuffer(file.slice(offset + have, offset + until)),
    );
    if (chunk.length !== until - have) throw new Error("Truncated RAR input");
    const kept = data.subarray(start - dataStart);
    data = new Uint8Array(kept.length + chunk.length);
    data.set(kept);
    data.set(chunk, kept.length);
    dataStart = start;
  };

  /** The next run of whole blocks, starting at one with Huffman tables. */
  const cut = (): Segment | undefined => {
    if (ended) return undefined;
    const start = scan;
    let here = false;
    while (scan + 2 <= packed) {
      need(start, Math.min(packed, scan + 5));
      const at = scan - dataStart;
      const flags = data[at]!;
      const sizeBytes = ((flags >> 3) & 3) + 1;
      if (sizeBytes === 4 || at + 2 + sizeBytes > data.length) {
        // Not a block header: the decoder reports the damage.
        scan = packed;
        here = true;
        break;
      }
      let size = 0;
      for (let i = 0; i < sizeBytes; i++) size += data[at + 2 + i]! * 256 ** i;
      if (flags & 0x80 && scan > start && scan - start >= SEGMENT_BYTES) break;
      if (size > HELPER_BLOCK_BYTES) here = true;
      scan += 2 + sizeBytes + size;
      // The decoder stops after the last block.
      if (flags & 0x40) {
        ended = true;
        break;
      }
    }
    if (scan + 2 > packed) ended = true;
    const end = Math.min(scan, packed);
    if (end <= start) return undefined;
    need(start, end);
    const bytes = new Uint8Array(end - start + padding);
    bytes.set(data.subarray(start - dataStart, end - dataStart));
    return { buffer: bytes.buffer, length: end - start, here, sent: false };
  };

  const segments: (Segment | undefined)[] = [];
  let failure: string | undefined;
  let wake: (() => void) | undefined;
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  let busy = 0;
  helper.worker.onmessage = ({ data: reply }: MessageEvent<RarSegmentReply>) => {
    if ("ready" in reply) helper.ready = true;
    else {
      busy--;
      if ("error" in reply) failure = reply.error;
      else segments[reply.id]!.tape = [reply.words, reply.literals];
    }
    notify();
  };
  helper.worker.onerror = (event) => {
    // A helper that failed to start is not used; one that holds segments fails the member.
    if (busy > 0) failure = event.message || "RAR helper failed";
    helper.ready = false;
    notify();
  };

  // The helper takes segments in order, after the one this worker applies next.
  let sendIndex = 0;
  const feed = (nextApply: number) => {
    sendIndex = Math.max(sendIndex, nextApply + 1);
    while (helper.ready && busy < PER_HELPER && sendIndex < nextApply + AHEAD) {
      while (sendIndex >= segments.length) {
        const segment = cut();
        if (!segment) return;
        segments.push(segment);
      }
      const segment = segments[sendIndex]!;
      if (!segment.here) {
        segment.sent = true;
        busy++;
        const job: RarSegmentJob = {
          id: sendIndex,
          buffer: segment.buffer,
          length: segment.length,
          version,
        };
        helper.worker.postMessage(job, [segment.buffer]);
      }
      sendIndex++;
    }
  };

  extractor.split_begin(index);
  try {
    for (let nextApply = 0; ; nextApply++) {
      let segment = segments[nextApply];
      if (!segment) {
        segment = cut();
        if (!segment) break;
        segments.push(segment);
      }
      feed(nextApply);
      while (segment.sent && !segment.tape && !failure) {
        await new Promise<void>((resolve) => (wake = resolve));
        feed(nextApply);
      }
      if (failure) throw new Error(failure);
      if (segment.tape) {
        const [words, literals] = segment.tape;
        extractor.split_apply(new Uint32Array(words), new Uint8Array(literals), write);
      } else {
        extractor.split_decode(new Uint8Array(segment.buffer), segment.length, write);
      }
      segments[nextApply] = undefined;
      // Lets replies arrive, and the helper report ready.
      await nextTurn();
    }
    extractor.split_end(write);
  } finally {
    helper.worker.onmessage = () => (helper.ready = true);
    helper.worker.onerror = () => (helper.ready = false);
  }
}
