import { archiveSuffix } from "../../logs/archives";
import { zipCore } from "../../wasm/zipCore";
import { notify, serve } from "../rpc";
import type { DecoderEvent } from "./decoderEvent";
import { EntrySink } from "./entrySink";
import { type ArchiveJob, type Checksums, type Extraction, readerOf } from "./extraction";
import type { RarHelper } from "./rarSegments";
import { extractPlainTar } from "./tarExtractor";

/** What a decoder tells while it goes over an archive. */
export type ArchiveEvent =
  | DecoderEvent
  /** Groups of RAR members for other decoders, before this one starts with its own. */
  | { type: "split"; groups: number[][] }
  /** How much of the whole archive this decoder is done with, from 0 to 1. */
  | { type: "progress"; share: number };

const tell = (event: ArchiveEvent) => notify(event);

/** Decodes any archive but RAR from its start to its end. */
function extractInOrder({ file, zip, sink, onProgress }: Extraction, format: string) {
  const read = readerOf(file);
  let writer = sink.begin("", 0, null, 0);
  zip.extract_archive_stream(
    file.size,
    format,
    (offset, target) => {
      read(offset, target);
      onProgress(offset / file.size);
    },
    (path, size) => (writer = sink.begin(path, size, null)),
    (bytes) => writer.write(bytes),
    () => writer.end(),
  );
}

/** Decodes the archives that are no ZIP files, with more threads where the format allows it. */
export class ArchiveDecoder {
  #isBusy = false;
  /** A helper started while idle, so a large RAR member never waits ~60 ms for one. */
  #warmHelper: RarHelper | undefined;

  /** Compiles the decoders and runs the RAR one, so the next archive starts at full speed. */
  async warmUp(): Promise<void> {
    const [{ rarCore }, { warmUpRar }, { RarHelper: Helper }, zip] = await Promise.all([
      import("../../wasm/rarCore"),
      import("./rarWarmUp"),
      import("./rarSegments"),
      zipCore.open(),
      // Only so that it is there when a RAR archive comes.
      import("./rarExtractor"),
    ]);
    const module = await rarCore.compile();
    if (this.#isBusy) return;
    this.#warmHelper = new Helper(module);
    const rar = await rarCore.open();
    if (this.#isBusy) return;
    await warmUpRar(
      rar,
      (bytes) => zip.crc32(bytes, 0),
      () => this.#isBusy,
    );
  }

  /** Decodes an archive, and tells what is in it while it does. */
  async extract(job: ArchiveJob): Promise<Checksums | undefined> {
    this.#isBusy = true;
    const [zip, header] = await Promise.all([zipCore.open(), job.file.slice(0, 512).arrayBuffer()]);
    const sink = new EntrySink(zip, job.pass);
    let percent = 0;
    const extraction: Extraction = {
      ...job,
      zip,
      sink,
      onProgress: (share) => {
        const next = Math.floor(share * 100);
        if (next !== percent) tell({ type: "progress", share });
        percent = next;
      },
      onSplit: (groups) => tell({ type: "split", groups }),
    };
    try {
      await this.#extract(extraction, new Uint8Array(header));
    } finally {
      sink.close();
    }
    return sink.checksums;
  }

  async #extract(job: Extraction, header: Uint8Array): Promise<void> {
    const { file, threads } = job;
    const suffix = archiveSuffix(header) ?? /\.(?:rar|tar)$/i.exec(file.name)?.[0];
    const format = suffix?.slice(1).toLowerCase() ?? "tar";
    if (format === "rar") {
      const helper = this.#warmHelper;
      this.#warmHelper = undefined;
      const { extractRar } = await import("./rarExtractor");
      return extractRar(job, helper);
    }
    if (format === "tar" && suffix) return extractPlainTar(job);
    if (format === "7z") {
      if (file.size < 32) throw new Error("Truncated 7z archive header");
      const { extractSevenZip } = await import("./sevenZipExtractor");
      if (await extractSevenZip(job)) return;
    }
    if (format === "xz" && threads > 1) {
      const { extractXzTar } = await import("./xzExtractor");
      if (await extractXzTar(job)) return;
    }
    if (format === "bz2" && threads > 1 && file.size >= 1024 * 1024) {
      const { extractBzipTar } = await import("./bzipExtractor");
      return extractBzipTar(job);
    }
    extractInOrder(job, format);
  }
}

serve(new ArchiveDecoder());
