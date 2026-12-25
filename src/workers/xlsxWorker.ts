import { type XlsxCore, xlsxCore, type XlsxWriter } from "../wasm/xlsxCore";
import { serve, transfer } from "./rpc";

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
    };

type ZipEntry = {
  path: string;
  chunks: Uint8Array<ArrayBuffer>[];
  compressedSize: number;
  size: number;
  crc: number;
};

const DRAIN_BYTES = 1 << 20;

const encoder = new TextEncoder();

/** Local headers, entry data and the central directory. Excel files stay far below ZIP64 limits. */
function zipChunks(entries: ZipEntry[]): Uint8Array<ArrayBuffer>[] {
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

/** Writes and compresses one Excel file, whose parts arrive in their order. */
export class XlsxFile {
  readonly #memory: WebAssembly.Memory;
  readonly #writer: XlsxWriter;
  readonly #entries: ZipEntry[] = [];
  #current: ZipEntry | undefined;

  constructor({ memory, XlsxWriter }: XlsxCore) {
    this.#memory = memory;
    this.#writer = new XlsxWriter();
  }

  /** Answers once parts can be added without a wait. */
  ready(): void {}

  add(op: XlsxOp): void {
    if (op.type === "entry") {
      this.#endEntry();
      this.#current = { path: op.path, chunks: [], compressedSize: 0, size: 0, crc: 0 };
    } else if (op.type === "xml") {
      const pointer = this.#writer.input_ptr(op.text.length * 3);
      this.#writer.write(this.#encode(op.text, pointer));
    } else if (op.type === "columns") this.#beginColumns(op);
    else this.#writeRows(op);
    if (this.#current && this.#writer.out_len() >= DRAIN_BYTES) this.#drain(this.#current);
  }

  /** The finished file. */
  finish(): Uint8Array<ArrayBuffer>[] {
    this.#endEntry();
    const chunks = zipChunks(this.#entries);
    return transfer(
      chunks,
      chunks.map(({ buffer }) => buffer),
    );
  }

  #beginColumns({ firstRow, hasHeight, columns }: Extract<XlsxOp, { type: "columns" }>) {
    this.#writer.begin_rows(firstRow, hasHeight);
    for (const column of columns) {
      if (column.kind === "number") this.#writer.number_column(column.style);
      else if (column.kind === "text") this.#writer.text_column(column.style);
      else this.#writer.choice_column();
    }
  }

  #writeRows({ choices, cells, text, count }: Extract<XlsxOp, { type: "rows" }>) {
    for (const { column, text, style } of choices) this.#writer.add_choice(column, text, style);
    const pointer = this.#writer.input_ptr(cells.byteLength + text.length * 3);
    new Uint8Array(this.#memory.buffer).set(new Uint8Array(cells.buffer), pointer);
    this.#writer.write_rows(count, this.#encode(text, pointer + cells.byteLength));
  }

  /** Writes `text` at `pointer` in the Wasm input, which has room for it. Returns its length. */
  #encode(text: string, pointer: number): number {
    return encoder.encodeInto(text, new Uint8Array(this.#memory.buffer, pointer)).written;
  }

  #endEntry() {
    const entry = this.#current;
    if (!entry) return;
    this.#writer.end_entry();
    this.#drain(entry);
    entry.crc = this.#writer.crc();
    entry.size = this.#writer.size();
    this.#entries.push(entry);
    this.#current = undefined;
  }

  /** Moves what is compressed so far out of the Wasm memory. */
  #drain(entry: ZipEntry) {
    const start = this.#writer.out_ptr();
    const chunk = new Uint8Array(this.#memory.buffer.slice(start, start + this.#writer.out_len()));
    this.#writer.clear_out();
    entry.chunks.push(chunk);
    entry.compressedSize += chunk.byteLength;
  }
}

serve(xlsxCore.open().then((core) => new XlsxFile(core)));
