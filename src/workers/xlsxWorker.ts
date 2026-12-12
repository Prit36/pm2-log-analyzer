import { xlsxCoreWasmBytes } from "../wasm/loadXlsxCore";
import { initSync, XlsxWriter } from "../wasm/pkg_xlsx/xlsx_core.js";

export type XlsxColumnSpec =
  | { kind: "number"; style: number }
  | { kind: "text"; style: number }
  | { kind: "choice"; choices: { text: string; style: number }[] };

/** Parts of the workbook in writing order; `entry` starts a file that the next ops fill. */
export type XlsxOp =
  | { type: "entry"; path: string }
  | { type: "xml"; text: string }
  | { type: "columns"; firstRow: number; hasHeight: boolean; columns: XlsxColumnSpec[] }
  /** `cells` and `text` are laid out as `XlsxWriter.write_rows` reads them. */
  | { type: "rows"; count: number; cells: Float64Array<ArrayBuffer>; text: string }
  | { type: "png"; path: string; image: ImageBitmap }
  | { type: "finish" };

export type XlsxReply =
  /** Sent once, when the worker can take ops. */
  { ready: true } | { chunks: Uint8Array<ArrayBuffer>[] } | { error: string };

type ZipEntry = {
  path: string;
  chunks: Uint8Array<ArrayBuffer>[];
  compressedSize: number;
  size: number;
  crc: number;
};

/** Level 3 measured as fast as level 1 on sheet XML, and 12% smaller. */
const XML_LEVEL = 3;
const DRAIN_BYTES = 1 << 20;

// SAFETY: The decoded bytes are ArrayBuffer-backed and satisfy BufferSource.
const { memory } = initSync({ module: xlsxCoreWasmBytes() as BufferSource });
const writer = new XlsxWriter(XML_LEVEL);
const encoder = new TextEncoder();
const entries: ZipEntry[] = [];
let current: ZipEntry | null = null;

function drain(entry: ZipEntry, from: XlsxWriter) {
  const start = from.out_ptr();
  const chunk = new Uint8Array(memory.buffer.slice(start, start + from.out_len()));
  from.clear_out();
  entry.chunks.push(chunk);
  entry.compressedSize += chunk.byteLength;
}

function endEntry(entry: ZipEntry, from: XlsxWriter) {
  from.end_entry();
  drain(entry, from);
  entry.crc = from.crc();
  entry.size = from.size();
  entries.push(entry);
}

function newEntry(path: string): ZipEntry {
  return { path, chunks: [], compressedSize: 0, size: 0, crc: 0 };
}

/** Writes `text` at `offset` in the Wasm input (which has room for it) and returns its length. */
function encodeText(text: string, pointer: number): number {
  return encoder.encodeInto(text, new Uint8Array(memory.buffer, pointer)).written;
}

function writeRows(op: Extract<XlsxOp, { type: "rows" }>) {
  const cellBytes = op.cells.byteLength;
  const pointer = writer.input_ptr(cellBytes + op.text.length * 3);
  new Uint8Array(memory.buffer).set(new Uint8Array(op.cells.buffer), pointer);
  writer.write_rows(op.count, encodeText(op.text, pointer + cellBytes));
}

function beginColumns(op: Extract<XlsxOp, { type: "columns" }>) {
  writer.begin_rows(op.firstRow, op.hasHeight);
  for (const column of op.columns) {
    if (column.kind === "number") writer.number_column(column.style);
    else if (column.kind === "text") writer.text_column(column.style);
    else {
      writer.choice_column();
      for (const choice of column.choices) writer.add_choice(choice.text, choice.style);
    }
  }
}

async function writePng(path: string, image: ImageBitmap) {
  const canvas = new OffscreenCanvas(image.width, image.height);
  canvas.getContext("bitmaprenderer")!.transferFromImageBitmap(image);
  const png = await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer();
  // PNG data is deflated already; level 0 only wraps it.
  const stored = new XlsxWriter(0);
  new Uint8Array(memory.buffer, stored.input_ptr(png.byteLength)).set(new Uint8Array(png));
  stored.write(png.byteLength);
  endEntry(newEntry(path), stored);
  stored.free();
}

/** Local headers, entry data and the central directory. Excel files stay far below ZIP64 limits. */
function zipChunks(): Uint8Array<ArrayBuffer>[] {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const directory: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  let directorySize = 0;
  // Some readers detect the format from the first entry.
  entries.sort(
    (a, b) => Number(b.path === "[Content_Types].xml") - Number(a.path === "[Content_Types].xml"),
  );
  for (const entry of entries) {
    const name = encoder.encode(entry.path);
    // Version 2.0, deflate, 1980-01-01, CRC and sizes: shared by both headers.
    const common = new DataView(new ArrayBuffer(26));
    common.setUint16(0, 20, true);
    common.setUint16(4, 8, true);
    common.setUint16(8, 0x21, true);
    common.setUint32(10, entry.crc, true);
    common.setUint32(14, entry.compressedSize, true);
    common.setUint32(18, entry.size, true);
    common.setUint16(22, name.byteLength, true);
    const shared = new Uint8Array(common.buffer);

    const local = new Uint8Array(30 + name.byteLength);
    new DataView(local.buffer).setUint32(0, 0x04034b50, true);
    local.set(shared, 4);
    local.set(name, 30);

    const central = new Uint8Array(46 + name.byteLength);
    const view = new DataView(central.buffer);
    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, 20, true);
    central.set(shared, 6);
    view.setUint32(42, offset, true);
    central.set(name, 46);

    chunks.push(local, ...entry.chunks);
    directory.push(central);
    offset += local.byteLength + entry.compressedSize;
    directorySize += central.byteLength;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  return [...chunks, ...directory, new Uint8Array(end.buffer)];
}

function endCurrent() {
  if (current) endEntry(current, writer);
  current = null;
}

async function handle(op: XlsxOp) {
  if (op.type === "entry") {
    endCurrent();
    current = newEntry(op.path);
  } else if (op.type === "xml") {
    writer.write(encodeText(op.text, writer.input_ptr(op.text.length * 3)));
  } else if (op.type === "columns") {
    beginColumns(op);
  } else if (op.type === "rows") {
    writeRows(op);
  } else if (op.type === "png") {
    await writePng(op.path, op.image);
  } else {
    endCurrent();
    const chunks = zipChunks();
    const reply: XlsxReply = { chunks };
    self.postMessage(reply, { transfer: chunks.map((chunk) => chunk.buffer) });
  }
  if (current && writer.out_len() >= DRAIN_BYTES) drain(current, writer);
}

let queue = Promise.resolve();
self.onmessage = (event: MessageEvent<XlsxOp>) => {
  queue = queue
    .then(() => handle(event.data))
    .catch((error) => {
      const reply: XlsxReply = { error: error instanceof Error ? error.message : String(error) };
      self.postMessage(reply);
    });
};

const ready: XlsxReply = { ready: true };
self.postMessage(ready);
