import type { LogKind } from "../../logs/kind";

/**
 * What a decoder tells about a file while it decodes it. `id` is the place of an entry in its
 * archive; the logs of an archive may come at the same time.
 */
export type DecoderEvent =
  /** A log starts, whose bytes follow in order. */
  | { type: "log"; id: number; log: DecodedLog }
  | { type: "chunk"; id: number; buffer: ArrayBuffer }
  /** All bytes of the log were sent. */
  | { type: "end"; id: number; size: number }
  /** An archive in this one, decoded as a whole or sliced without copying. */
  | {
      type: "archive";
      id: number;
      name: string;
      buffer: ArrayBuffer | Blob;
      crc32?: number | undefined;
      /** Set when `buffer` is an unchecked slice whose CRC-32 must match this value. */
      verifyCrc32?: number | undefined;
    };

export type DecodedLog = {
  /** Without a folder or the suffix of a gzip file. */
  name: string;
  kind: LogKind;
  /** As the archive says, which for gzip files may be wrong. */
  size: number;
  /** CRC-32 of the bytes, when the archive stores it or they are few. */
  crc32?: number | undefined;
  /** Takes the buffers of chunks back, to use them again. */
  recycle?: MessagePort | undefined;
};
