import type { Bytes } from "../../wasm/core";
import type { RarExtractor } from "../../wasm/rarCore";
import { tell, transfer, WorkerThread } from "../rpc";
import { readNow } from "./extraction";
import type { RarSegments, RarTape } from "./rarSegmentWorker";
import SegmentWorker from "./rarSegmentWorker.ts?worker";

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
  /** `length` bytes of whole blocks, then padding. */
  blocks: Bytes;
  length: number;
  /** Left to this worker: it holds a block too large for a helper. */
  here: boolean;
  /** Set once the helper has it. */
  tape?: Promise<RarTape>;
};

/**
 * A worker that turns segments into tapes. One is enough: applying is the slower half. It takes
 * about 70 ms to start, so it can do that while the archive opens.
 */
export class RarHelper {
  /** Segments that it has not answered. */
  #busy = 0;
  /** Whether it has started. One that fails to is not used. */
  #isReady = false;
  readonly #thread = new WorkerThread<RarSegments>(new SegmentWorker());

  constructor(module: WebAssembly.Module) {
    this.#thread.call.open(module).then(
      () => (this.#isReady = true),
      () => {},
    );
  }

  get canTakeMore(): boolean {
    return this.#isReady && this.#busy < PER_HELPER;
  }

  decode(blocks: Bytes, length: number, version: number): Promise<RarTape> {
    this.#busy++;
    const tape = this.#thread.call
      .decode(transfer(blocks, [blocks.buffer]), length, version)
      .finally(() => this.#busy--);
    // It may fail while an earlier one is awaited.
    tell(tape);
    return tape;
  }

  end(): void {
    this.#thread.end();
  }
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
 * `range` is `RarExtractor.split_range`, `padding` is `rar_segment_padding`, and `write` gets
 * the output like `extract`'s callback.
 */
export async function decodeRarSegments(
  file: File,
  extractor: RarExtractor,
  helper: RarHelper,
  index: number,
  range: ArrayLike<number>,
  padding: number,
  write: (bytes: Uint8Array) => void,
): Promise<void> {
  const [offset, packed, version] = [range[0]!, range[1]!, range[2]!];
  // Packed bytes from `dataStart` (relative to the member's data), read as needed.
  let data = new Uint8Array(0);
  let dataStart = 0;
  let scan = 0;
  let ended = false;
  const need = (start: number, end: number) => {
    const have = dataStart + data.length;
    if (end <= have) return;
    const until = Math.min(packed, Math.max(end, have + READ_BYTES));
    const chunk = readNow(file, offset + have, offset + until);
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
    return { blocks: bytes, length: end - start, here };
  };

  const segments: (Segment | undefined)[] = [];
  // The helper takes segments in order, after the one this worker applies next.
  let sendIndex = 0;
  const feed = (nextApply: number) => {
    sendIndex = Math.max(sendIndex, nextApply + 1);
    while (helper.canTakeMore && sendIndex < nextApply + AHEAD) {
      while (sendIndex >= segments.length) {
        const segment = cut();
        if (!segment) return;
        segments.push(segment);
      }
      const segment = segments[sendIndex]!;
      if (!segment.here) segment.tape = helper.decode(segment.blocks, segment.length, version);
      sendIndex++;
    }
  };

  extractor.split_begin(index);
  for (let nextApply = 0; ; nextApply++) {
    let segment = segments[nextApply];
    if (!segment) {
      segment = cut();
      if (!segment) break;
      segments.push(segment);
    }
    feed(nextApply);
    if (segment.tape) {
      const { words, literals } = await segment.tape;
      feed(nextApply);
      extractor.split_apply(words, literals, write);
    } else extractor.split_decode(segment.blocks, segment.length, write);
    segments[nextApply] = undefined;
    // Lets replies arrive, and the helper report ready.
    await nextTurn();
  }
  extractor.split_end(write);
}
