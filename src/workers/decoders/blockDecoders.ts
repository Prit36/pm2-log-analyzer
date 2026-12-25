import { type Remote, tell, WorkerThread } from "../rpc";
import type { BlockDecoder } from "./blockWorker";
import BlockWorker from "./blockWorker.ts?worker";

/** Decodes blocks in several threads. */
export class BlockDecoders {
  readonly #threads: WorkerThread<BlockDecoder>[];

  constructor(count: number, module: WebAssembly.Module) {
    this.#threads = Array.from({ length: count }, () => {
      const thread = new WorkerThread<BlockDecoder>(new BlockWorker());
      tell(thread.call.open(module));
      return thread;
    });
  }

  /** The results of `decode` for all blocks, in their order. Each thread is one block ahead. */
  async *decode<Block, Result>(
    blocks: Block[],
    decode: (decoder: Remote<BlockDecoder>, block: Block) => Promise<Result>,
  ): AsyncGenerator<Result, void> {
    const count = this.#threads.length;
    const start = (block: Block, index: number) => {
      const result = decode(this.#threads[index % count]!.call, block);
      // It may fail while an earlier one is awaited.
      tell(result);
      return result;
    };
    const running = blocks.slice(0, count).map(start);
    for (let index = 0; index < blocks.length; index++) {
      const result = await running[index % count]!;
      const next = index + count;
      if (next < blocks.length) running[index % count] = start(blocks[next]!, next);
      yield result;
    }
  }

  end(): void {
    for (const thread of this.#threads) thread.end();
  }
}
