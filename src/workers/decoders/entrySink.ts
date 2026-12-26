import { baseName, identifyFile } from "../../logs/archives";
import type { ZipCore } from "../../wasm/zipCore";
import { notify, transfer } from "../rpc";
import type { DecoderEvent } from "./decoderEvent";

const WINDOW = 8 * 1024 * 1024;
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
  #lastId = 0;

  constructor(zip: ZipCore, pass: ArchivePass | undefined) {
    this.#zip = zip;
    this.#only = pass?.only && new Set(pass.only);
    this.checksums = pass?.checksums ? [] : undefined;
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

  #smallCrc(data: Uint8Array, size: number): number | undefined {
    return data.length === size && size <= SMALL_ENTRY ? this.#zip.crc32(data, 0) : undefined;
  }

  #checksumWriter(id: number, checksums: [number, number][]): EntryWriter {
    let crc32 = 0;
    return {
      write: (view) => {
        // Copied first: the view may be in the memory that this call can grow.
        crc32 = this.#zip.crc32(view.slice(), crc32);
      },
      end: () => void checksums.push([id, crc32]),
    };
  }

  /** Sends a log a window at a time, so that it is parsed while it decodes. */
  #writer(path: string, size: number, storedCrc: number | null, id: number): EntryWriter {
    let skip = false;
    let written = 0;
    let window = new Uint8Array(Math.min(WINDOW, size));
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
      if (kind !== "archive") tell({ type: "log", id, log: { name, kind, size, crc32 } }, []);
      else {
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
      window = new Uint8Array(Math.min(WINDOW, size - written));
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
