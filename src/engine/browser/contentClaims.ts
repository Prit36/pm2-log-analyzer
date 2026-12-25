/** Which logs hold the same bytes; `desktop/src/import/content.rs` is the desktop's side of it. */

import type { LogKind } from "../../logs/kind";
import { fileCrc32 } from "./decoders";

/** The bytes of a log, identified by their CRC-32 and size. */
export type LogContent = {
  /** Every size the bytes can have; only contents that share one are compared. */
  sizes: number[];
  /** Gives the identity (`contentKey`), or a promise of it if the bytes have to be read. */
  key: () => string | Promise<string>;
};

const contentKey = (crc32: number, size: number) => `${crc32}:${size}`;

/** Bytes whose CRC-32 is known. */
export function knownContent(crc32: number, size: number): LogContent {
  const key = contentKey(crc32, size);
  return { sizes: [size], key: () => key };
}

/** Bytes whose CRC-32 `find` gives; it is called at most once. */
export function unreadContent(sizes: number[], find: () => Promise<LogContent>): LogContent {
  let key: Promise<string> | undefined;
  return { sizes, key: () => (key ??= find().then((content) => content.key())) };
}

/** A log that nothing is compared with. */
export const UNIQUE: LogContent = { sizes: [], key: () => "" };

export function fileContent(file: File): LogContent {
  return unreadContent([file.size], async () => knownContent(await fileCrc32(file), file.size));
}

/** What an import knows of the logs that were there before each one. */
export class ContentClaims {
  /** The kinds of the loaded logs that some claimed ones are copies of. */
  readonly alreadyIn = new Set<LogKind>();
  readonly #loaded = new Map<LogContent, LogKind>();
  readonly #bySize = new Map<number, LogContent[]>();
  readonly #copied = new Set<LogContent>();

  constructor(loaded: Iterable<[LogKind, LogContent]>) {
    for (const [kind, content] of loaded) {
      this.#loaded.set(content, kind);
      this.#register(content);
    }
  }

  /**
   * Claims a log, and tells whether it is the first with its bytes. The answer is a promise only
   * if bytes have to be read for it.
   */
  claim(content: LogContent): boolean | Promise<boolean> {
    const earlier = this.#register(content);
    if (earlier.length === 0) return true;
    const key = content.key();
    const others = earlier.map((other) => other.key());
    if (typeof key === "string") {
      const same = others.indexOf(key);
      if (same >= 0) return this.#reject(earlier[same]!);
      if (others.every((other) => typeof other === "string")) return true;
    }
    return this.#compare(key, earlier, others);
  }

  async #compare(
    key: string | Promise<string>,
    earlier: LogContent[],
    others: (string | Promise<string>)[],
  ): Promise<boolean> {
    // What cannot be read is like nothing else; the import finds out by itself.
    const known = await Promise.allSettled([key, ...others]);
    const [own, ...rest] = known.map((it) => (it.status === "fulfilled" ? it.value : undefined));
    const same = own === undefined ? -1 : rest.indexOf(own);
    return same < 0 || this.#reject(earlier[same]!);
  }

  /** Whether a log was left out as a copy of this one. */
  hasCopy(content: LogContent): boolean {
    return this.#copied.has(content);
  }

  #reject(original: LogContent): false {
    this.#copied.add(original);
    const kind = this.#loaded.get(original);
    if (kind) this.alreadyIn.add(kind);
    return false;
  }

  /** Adds `content`, and returns the earlier ones that could have the same bytes. */
  #register(content: LogContent): LogContent[] {
    const earlier = new Set<LogContent>();
    for (const size of new Set(content.sizes)) {
      const same = this.#bySize.get(size);
      if (!same) this.#bySize.set(size, [content]);
      else {
        for (const other of same) earlier.add(other);
        same.push(content);
      }
    }
    return [...earlier];
  }
}
