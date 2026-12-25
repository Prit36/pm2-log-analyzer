import type { TarStream } from "../../wasm/zipCore";
import type { Extraction } from "./extraction";

/** Reads a TAR file that comes in pieces, and passes its entries on. */
export function tarEntries({ zip, sink }: Extraction): TarStream {
  let writer = sink.begin("", 0, null, 0);
  return new zip.TarStream(
    (path, size) => (writer = sink.begin(path, size, null)),
    (bytes) => writer.write(bytes),
    () => writer.end(),
  );
}
