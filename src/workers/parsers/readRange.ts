import { FEED_BYTES } from "./wasmFeed";

/** The bytes `[start, end)` of a file. Consume each view before asking for the next one. */
export async function* readRange(
  file: Blob,
  start: number,
  end: number,
): AsyncGenerator<Uint8Array<ArrayBuffer>, void> {
  if (start >= end) return;
  const stream = file.slice(start, end).stream();
  let reader: ReadableStreamBYOBReader;
  try {
    reader = stream.getReader({ mode: "byob" });
  } catch (error) {
    // Some browsers expose a regular stream for blobs instead of a byte stream.
    if (!(error instanceof TypeError)) throw error;
    const fallback = stream.getReader();
    try {
      for (let read = await fallback.read(); !read.done; read = await fallback.read()) {
        yield read.value;
      }
    } finally {
      await fallback.cancel();
    }
    return;
  }
  // The reader transfers the buffer back with each result. Reuse its full capacity
  // even when the file supplied only a short chunk.
  let buffer = new ArrayBuffer(Math.min(FEED_BYTES, end - start));
  try {
    for (;;) {
      const { done, value } = await reader.read(new Uint8Array(buffer));
      if (done) return;
      yield value;
      buffer = value.buffer;
    }
  } finally {
    // Also stops a read the caller does not need to the end.
    await reader.cancel();
  }
}
