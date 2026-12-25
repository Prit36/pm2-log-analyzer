import type { LogFile } from "../../logs/logFile";
import type { LogKind } from "../../logs/kind";
import { compareOrder, type LogOrder } from "../../logs/logOrder";
import type { DecodedLog } from "../../workers/decoders/decoderEvent";
import type { LogContent as ParsedContent, LogParser } from "../../workers/parsers/logParser";
import { type Remote, tell, transfer } from "../../workers/rpc";
import type { ImportOptions } from "../engine";
import { readReport } from "../reports";
import type { LogContent } from "./contentClaims";
import { parserOf } from "./parsers";

/** A log of the import, which is loaded when that ends. */
type Log = { order: LogOrder; file: LogFile; content: LogContent };

/** Takes the bytes of a log while they are decoded. */
export type LogStream = {
  chunk(buffer: ArrayBuffer): void;
  end(size: number): void;
  /** The rest of the log cannot be decoded. */
  fail(): void;
};

/** What an import does with the logs of one kind. */
export class KindImport {
  readonly #kind: LogKind;
  readonly #options: ImportOptions;
  /** Learns of the logs once they are loaded. */
  readonly #onLoaded: (contents: LogContent[]) => void;
  readonly #parser: Remote<LogParser<ParsedContent>>;
  readonly #logs = new Set<Log>();
  /** Failed logs of which the parser has yet to say whether it keeps them. */
  readonly #failing: Promise<void>[] = [];
  /** The logs that could not be decoded to their end. */
  readonly damaged: { order: LogOrder; content: LogContent }[] = [];
  /** Bytes that the parser expects of logs that are not open yet. */
  #expected = 0;
  #hasBegun = false;
  /** Whether the parser is not to hear of this import any more. */
  #isOver = false;
  #lastId = 0;

  constructor(kind: LogKind, options: ImportOptions, onLoaded: (contents: LogContent[]) => void) {
    this.#kind = kind;
    this.#options = options;
    this.#onLoaded = onLoaded;
    this.#parser = parserOf(kind).call;
  }

  get names(): string[] {
    return [...this.#logs].map(({ file }) => file.name);
  }

  /** Learns early of logs with so many bytes. */
  expect(bytes: number): void {
    if (this.#isOver || bytes <= 0) return;
    this.#begin();
    this.#expected += bytes;
    tell(this.#parser.expect(bytes));
  }

  addFile(order: LogOrder, file: File, content: LogContent): void {
    if (this.#isOver) return;
    this.#begin();
    this.#logs.add({ order, file: { name: file.name, size: file.size }, content });
    tell(this.#parser.file(order, file));
  }

  /** Adds a log that is being decoded. */
  open(order: LogOrder, { name, size, recycle }: DecodedLog, content: LogContent): LogStream {
    const id = ++this.#lastId;
    const log = { order, file: { name, size }, content };
    if (!this.#isOver) {
      this.expect(size - this.#expected);
      this.#expected = Math.max(0, this.#expected - size);
      this.#begin();
      this.#logs.add(log);
      if (recycle) transfer(recycle, [recycle]);
      tell(this.#parser.open(id, order, recycle));
    }
    return {
      chunk: (buffer) => {
        if (!this.#isOver) tell(this.#parser.chunk(id, transfer(buffer, [buffer])));
      },
      end: (decodedSize) => {
        // The size at the end of a gzip file can be wrong.
        log.file.size = decodedSize;
        if (!this.#isOver) tell(this.#parser.close(id, false));
      },
      fail: () => {
        if (this.#isOver) return;
        this.damaged.push(log);
        const closed = this.#parser.close(id, true).then((isKept) => {
          if (!isKept) this.#logs.delete(log);
        });
        tell(closed);
        this.#failing.push(closed);
      },
    };
  }

  /** Loads the logs. Returns how many there are. */
  async finish(): Promise<number> {
    await Promise.all(this.#failing);
    if (this.#isOver) return 0;
    if (this.#logs.size === 0) {
      this.cancel();
      return 0;
    }
    this.#isOver = true;
    const { filters, onReport } = this.#options;
    const report = await this.#parser.finish(JSON.stringify(filters[this.#kind]));
    const logs = [...this.#logs].toSorted((a, b) => compareOrder(a.order, b.order));
    this.#onLoaded(logs.map(({ content }) => content));
    onReport(
      this.#kind,
      readReport(this.#kind, report),
      logs.map(({ file }) => file),
    );
    return logs.length;
  }

  /** Forgets the logs, unless they are loaded. */
  cancel(): void {
    this.#isOver = true;
    if (this.#hasBegun) tell(this.#parser.cancel());
  }

  #begin() {
    if (this.#hasBegun) return;
    this.#hasBegun = true;
    const { append, filters } = this.#options;
    tell(this.#parser.begin(append, JSON.stringify(filters[this.#kind])));
  }
}
