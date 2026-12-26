import { baseName, identifyFile } from "../../logs/archives";
import type { ZipCore } from "../../wasm/zipCore";
import { notify, transfer } from "../rpc";
import type { DecoderEvent } from "./decoderEvent";

const WINDOW = 4 * 1024 * 1024;
const MAX_SPARE_WINDOWS = 4;
/** Entries up to this size always get a CRC-32, which costs less than another pass. */
const SMALL_ENTRY = 1024 * 1024;

const tell = (event: DecoderEvent, moved: Transferable[]) => notify(transfer(event, moved));

/** What another pass over an archive returns that was already decoded. */
export type ArchivePass = {
  /** Decode only the entries with these ids. */
  only?: number[];
  /** Return the CRC-32 of every entry instead of its bytes. */
  checksums?: boolean;
};

/** Tells what the entries of an archive are, as they are decoded. */
export class EntrySink {
  /** Entry ids and CRC-32s, in a pass for those. */
  readonly checksums: [id: number, crc32: number][] | undefined;
  readonly #zip: ZipCore;
  readonly #only: Set<number> | undefined;
  readonly #spare: ArrayBuffer[] = [];
  readonly #ports: MessagePort[] = [];
  #lastId = 0;

  constructor(zip: ZipCore, pass: ArchivePass | undefined) {
    this.#zip = zip;
    this.#only = pass?.only && new Set(pass.only);
    this.checksums = pass?.checksums ? [] : undefined;
  }

  /** Closes recycle channels opened for streamed entries. */
  close(): void {
    for (const port of this.#ports) port.close();
    this.#ports.length = 0;
    this.#spare.length = 0;
  }

  /** The id of the next entry, in archive order. */
  nextId(): number {
    return ++this.#lastId;
  }

  /** Whether this pass needs an entry. */
  needs(id: number): boolean {
    return !this.#only || this.#only.has(id);
  }

  /** Whether this pass goes over all entries for the first time. */
  get isFullPass(): boolean {
    return !this.#only && !this.checksums;
  }

  /** Emits a nested archive backed directly by a file slice without copying its bytes. */
  archiveBlob(
    path: string,
    head: Uint8Array,
    blob: Blob,
    storedCrc: number | null,
    verifyCrc32: number | undefined,
    id = this.nextId(),
  ): boolean {
    const { name, kind } = identifyFile(baseName(path), head);
    if (kind !== "archive") return false;
    if (!this.needs(id)) return true;
    if (this.checksums) {
      if (storedCrc !== null) this.checksums.push([id, storedCrc]);
      return storedCrc !== null;
    }
    const crc32 = storedCrc ?? undefined;
    tell({ type: "archive", id, name, buffer: blob, crc32, verifyCrc32 }, []);
    return true;
  }

  /** Takes an entry that was decoded as a whole, in an array of its own. */
  whole(path: string, data: Uint8Array, storedCrc: number | null, id = this.nextId()): void {
    if (!this.needs(id)) return;
    if (this.checksums) {
      this.checksums.push([id, storedCrc ?? this.#zip.crc32(data, 0)]);
      return;
    }
    const crc32 = storedCrc ?? this.#smallCrc(data, data.length);
    const { name, kind } = identifyFile(baseName(path), data);
    if (kind === "unknown") return;
    // SAFETY: the decoders allocate an array for each entry.
    const buffer = data.buffer as ArrayBuffer;
    if (kind === "archive") {
      tell({ type: "archive", id, name, buffer, crc32 }, [buffer]);
      return;
    }
    const size = data.length;
    tell({ type: "log", id, log: { name, kind, size, crc32 } }, []);
    tell({ type: "chunk", id, buffer }, [buffer]);
    tell({ type: "end", id, size }, []);
  }

  /** Takes an entry in pieces. */
  begin(path: string, size: number, storedCrc: number | null, id = this.nextId()): EntryWriter {
    if (!this.needs(id)) return { write() {}, end() {} };
    if (this.checksums) return this.#checksumWriter(id, this.checksums);
    return this.#writer(path, size, storedCrc, id);
  }

  #allocWindow(length: number): Uint8Array<ArrayBuffer> {
    if (length === WINDOW) {
      const reused = this.#spare.pop();
      if (reused) return new Uint8Array(reused);
    }
    return new Uint8Array(length);
  }

  #openRecyclePort(): MessagePort {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
      if (data.byteLength === WINDOW && this.#spare.length < MAX_SPARE_WINDOWS) {
        this.#spare.push(data);
      }
    };
    this.#ports.push(port1);
    return port2;
  }

  #smallCrc(data: Uint8Array, size: number): number | undefined {
    return data.length === size && size <= SMALL_ENTRY ? this.#zip.crc32(data, 0) : undefined;
  }

  #checksumWriter(id: number, checksums: [number, number][]): EntryWriter {
    let crc32 = 0;
    return {
      write: (view) => {
        // Views inside zip's linear memory are hashed in place; other buffers cannot be detached by zip.alloc.
        crc32 =
          view.buffer === this.#zip.memory.buffer
            ? this.#zip.crc32_at(view.byteOffset, view.byteLength, crc32)
            : this.#zip.crc32(view, crc32);
      },
      end: () => void checksums.push([id, crc32]),
    };
  }

  /** Sends a log a window at a time, so that it is parsed while it decodes. */
  #writer(path: string, size: number, storedCrc: number | null, id: number): EntryWriter {
    let skip = false;
    let written = 0;
    let window = this.#allocWindow(Math.min(WINDOW, size));
    let filled = 0;
    /** Set for an archive, which is sent as a whole. */
    let whole: { name: string; crc32: number | undefined } | undefined;

    const mismatch = () => new Error(`Decoded size mismatch for ${path}`);
    /** Called once, when the first window is full. */
    const identify = () => {
      const head = window.subarray(0, filled);
      const { name, kind } = identifyFile(baseName(path), head);
      if (kind === "unknown") {
        skip = true;
        return;
      }
      const crc32 = storedCrc ?? this.#smallCrc(head, size);
      if (kind !== "archive") {
        const recycle = this.#openRecyclePort();
        tell({ type: "log", id, log: { name, kind, size, crc32, recycle } }, [recycle]);
      } else {
        whole = { name, crc32 };
        const bytes = new Uint8Array(size);
        bytes.set(head);
        window = bytes;
      }
    };
    const flush = () => {
      if (filled > 0 && !skip) {
        const buffer = filled === window.length ? window.buffer : window.slice(0, filled).buffer;
        tell({ type: "chunk", id, buffer }, [buffer]);
      }
      written += filled;
      window = this.#allocWindow(Math.min(WINDOW, size - written));
      filled = 0;
    };

    return {
      write(view) {
        for (let offset = 0; offset < view.length;) {
          if (filled === window.length) {
            if (written + filled === size) throw mismatch();
            flush();
          }
          const piece = view.subarray(offset, offset + window.length - filled);
          window.set(piece, filled);
          filled += piece.length;
          offset += piece.length;
          if (written === 0 && filled === window.length && !whole) identify();
        }
      },
      end() {
        if (written + filled !== size) throw mismatch();
        if (skip) return;
        if (whole) {
          const { buffer } = window;
          tell({ type: "archive", id, ...whole, buffer }, [buffer]);
          return;
        }
        flush();
        tell({ type: "end", id, size }, []);
      },
    };
  }
}

type EntryWriter = { write(view: Uint8Array): void; end(): void };
