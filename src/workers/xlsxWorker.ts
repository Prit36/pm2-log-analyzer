import { compileXlsxCoreModule } from "../wasm/loadXlsxCore";
import init, { XlsxWriter } from "../wasm/pkg_xlsx/xlsx_core.js";

export type XlsxColumnSpec = { kind: "number" | "text"; style: number } | { kind: "choice" };

/** A value of the choice column at index `column`, whose cells hold its position. */
export type XlsxChoice = { column: number; text: string; style: number };

/** Parts of the workbook in writing order; `entry` starts a file that the next ops fill. */
export type XlsxOp =
  | { type: "entry"; path: string }
  | { type: "xml"; text: string }
  | { type: "columns"; firstRow: number; hasHeight: boolean; columns: XlsxColumnSpec[] }
  /**
   * `cells` and `text` are laid out as `XlsxWriter.write_rows` reads them. `choices` are the
   * values these rows are the first to use.
   */
  | {
      type: "rows";
      count: number;
      cells: Float64Array<ArrayBuffer>;
      text: string;
      choices: XlsxChoice[];
    }
  | { type: "png"; path: string; image: ImageBitmap }
  | { type: "finish" };

export type XlsxReply =
  /** Sent once, when the worker can take ops. */
  { ready: true } | { chunks: Uint8Array<ArrayBuffer>[] } | { error: string };

type ZipEntry = {
  path: string;
  deflated: boolean;
  chunks: Uint8Array<ArrayBuffer>[];
  compressedSize: number;
  size: number;
  crc: number;
};

const DRAIN_BYTES = 1 << 20;

// Set by `start`, which every op waits for.
let memory: WebAssembly.Memory;
let writer: XlsxWriter;
const encoder = new TextEncoder();
const entries: ZipEntry[] = [];
/** PNGs being encoded, off this thread, while rows are written. */
const images: Promise<void>[] = [];
let current: ZipEntry | null = null;

function drain(entry: ZipEntry) {
  const start = writer.out_ptr();
  const chunk = new Uint8Array(memory.buffer.slice(start, start + writer.out_len()));
  writer.clear_out();
  entry.chunks.push(chunk);
  entry.compressedSize += chunk.byteLength;
}

/** Writes `text` at `offset` in the Wasm input (which has room for it) and returns its length. */
function encodeText(text: string, pointer: number): number {
  return encoder.encodeInto(text, new Uint8Array(memory.buffer, pointer)).written;
}

function writeRows(op: Extract<XlsxOp, { type: "rows" }>) {
  for (const { column, text, style } of op.choices) writer.add_choice(column, text, style);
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
    else writer.choice_column();
  }
}

async function encodePng(image: ImageBitmap): Promise<Uint8Array<ArrayBuffer>> {
  const canvas = new OffscreenCanvas(image.width, image.height);
  canvas.getContext("bitmaprenderer")!.transferFromImageBitmap(image);
  const png = await canvas.convertToBlob({ type: "image/png" });
  return new Uint8Array(await png.arrayBuffer());
}

/** Adds a PNG as it is: its data is compressed already. */
function addPng(path: string, png: Uint8Array<ArrayBuffer>) {
  const size = png.byteLength;
  // May grow the memory, which replaces its buffer.
  const pointer = writer.input_ptr(size);
  new Uint8Array(memory.buffer, pointer).set(png);
  const crc = writer.checksum(size);
  entries.push({ path, deflated: false, chunks: [png], compressedSize: size, size, crc });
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
    // Version 2.0, method, 1980-01-01, CRC and sizes: shared by both headers.
    const common = new DataView(new ArrayBuffer(26));
    common.setUint16(0, 20, true);
    common.setUint16(4, entry.deflated ? 8 : 0, true);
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
  if (!current) return;
  writer.end_entry();
  drain(current);
  current.crc = writer.crc();
  current.size = writer.size();
  entries.push(current);
  current = null;
}

async function handle(op: XlsxOp) {
  if (op.type === "entry") {
    endCurrent();
    current = { path: op.path, deflated: true, chunks: [], compressedSize: 0, size: 0, crc: 0 };
  } else if (op.type === "xml") {
    writer.write(encodeText(op.text, writer.input_ptr(op.text.length * 3)));
  } else if (op.type === "columns") {
    beginColumns(op);
  } else if (op.type === "rows") {
    writeRows(op);
  } else if (op.type === "png") {
    const { path } = op;
    images.push(encodePng(op.image).then((png) => addPng(path, png)));
  } else {
    endCurrent();
    await Promise.all(images);
    const chunks = zipChunks();
    const reply: XlsxReply = { chunks };
    self.postMessage(reply, { transfer: chunks.map((chunk) => chunk.buffer) });
  }
  if (current && writer.out_len() >= DRAIN_BYTES) drain(current);
}

async function start() {
  ({ memory } = await init({ module_or_path: await compileXlsxCoreModule() }));
  writer = new XlsxWriter();
  const ready: XlsxReply = { ready: true };
  self.postMessage(ready);
}

function fail(error: unknown) {
  const reply: XlsxReply = { error: error instanceof Error ? error.message : String(error) };
  self.postMessage(reply);
}

let queue = start().catch(fail);
self.onmessage = (event: MessageEvent<XlsxOp>) => {
  queue = queue.then(() => handle(event.data)).catch(fail);
};
