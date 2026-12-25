import { zipCore } from "../../wasm/zipCore";
import { BlockDecoders } from "./blockDecoders";
import type { XzBlock } from "./blockWorker";
import { type Extraction, readNow } from "./extraction";
import { tarEntries } from "./tarEntries";

type XzPlan = { check: number; blocks: Omit<XzBlock, "file" | "check">[] };

/** Bytes read at once, as the index takes many small reads. */
const READ_BYTES = 1024 * 1024;

/** The blocks of an XZ file, if it lists more than one. */
function planOf({ file, zip }: Extraction): XzPlan | undefined {
  let cached = new Uint8Array();
  let cachedOffset = -1;
  const json = zip.inspect_xz_blob(file.size, (offset, target) => {
    const end = offset + target.length;
    if (offset < cachedOffset || end > cachedOffset + cached.length) {
      cachedOffset = Math.floor(offset / READ_BYTES) * READ_BYTES;
      cached = readNow(
        file,
        cachedOffset,
        Math.max(end, Math.min(cachedOffset + READ_BYTES, file.size)),
      );
    }
    target.set(cached.subarray(offset - cachedOffset, end - cachedOffset));
  });
  if (!json) return undefined;
  // SAFETY: Rust validates the XZ index, bounds, block headers and dictionary sizes.
  const plan = JSON.parse(json) as XzPlan;
  return plan.blocks.length > 1 ? plan : undefined;
}

/** Decodes archives of several XZ blocks in parallel, and returns false for others. */
export async function extractXzTar(job: Extraction): Promise<boolean> {
  const plan = planOf(job);
  if (!plan) return false;
  const { file, threads, onProgress } = job;
  const { check, blocks } = plan;
  const count = Math.min(4, threads, navigator.hardwareConcurrency || 4, blocks.length);
  const decoders = new BlockDecoders(count, await zipCore.compile());
  const tar = tarEntries(job);
  try {
    let done = 0;
    const decoded = decoders.decode(blocks, (decoder, block) =>
      decoder.xz({ file, check, ...block }),
    );
    for await (const bytes of decoded) {
      tar.feed(bytes);
      onProgress(++done / blocks.length);
    }
    tar.finish();
    return true;
  } finally {
    tar.free();
    decoders.end();
  }
}
