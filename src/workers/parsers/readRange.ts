/**
 * The bytes `[start, end)` of a file, in chunks as they are read. Up to about 2 MB arrive
 * while the last chunk is parsed. This is faster than reading slices as whole buffers, and
 * needs no memory for the slices still ahead.
 */
export async function* readRange(
  file: Blob,
  start: number,
  end: number,
): AsyncGenerator<Uint8Array<ArrayBuffer>, void> {
  if (start >= end) return;
  const reader = file.slice(start, end).stream().getReader();
  try {
    for (let read = await reader.read(); !read.done; read = await reader.read()) yield read.value;
  } finally {
    // Also stops a read the caller does not need to the end.
    await reader.cancel();
  }
}
