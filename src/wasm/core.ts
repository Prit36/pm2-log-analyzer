/** Loads the Rust cores and passes calls on. `wasm/js-core` is the other side. */

export type WasmCore = { memory: WebAssembly.Memory };

/** An object that lives in Wasm memory until `free`, or until it is garbage-collected. */
export type WasmObject = { free(): void };

/** Bytes in an array of their own, which can be moved to another thread. */
export type Bytes = Uint8Array<ArrayBuffer>;

/** Gets bytes from an offset of the source on; it has to fill the target. */
export type ReadCallback = (offset: number, target: Bytes) => void;

/** A core that this thread and other ones can run. `T` declares what its Rust code exports. */
export class Core<T extends WasmCore> {
  readonly #url: string;
  #module: Promise<WebAssembly.Module> | undefined;
  #instance: Promise<T> | undefined;

  constructor(url: string) {
    this.#url = url;
  }

  /** Compiles once. The module can be sent to other threads, which `open` it. */
  compile(): Promise<WebAssembly.Module> {
    return (this.#module ??= WebAssembly.compileStreaming(fetch(this.#url)));
  }

  /** The instance of this thread. */
  open(module: WebAssembly.Module | Promise<WebAssembly.Module> = this.compile()): Promise<T> {
    return (this.#instance ??= Promise.resolve(module).then(instantiate<T>));
  }
}

/** Where a Rust object is; 0 once it is freed or given away. */
type Handle = { address: number; free: (address: number) => void };

class Instance {
  readonly handle: Handle;

  constructor(handle: Handle) {
    this.handle = handle;
    collected.register(this, handle);
  }

  free() {
    this.handle.free(take(this.handle));
  }
}

const collected = new FinalizationRegistry<Handle>((handle) => handle.free(take(handle)));

function take(handle: Handle): number {
  const { address } = handle;
  handle.address = 0;
  return address;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

async function instantiate<T>(module: WebAssembly.Module): Promise<T> {
  const functions = new Map<number, (...args: unknown[]) => void>();
  let lastFunction = 0;
  // What the running call throws, or returns if that is not a number.
  let thrown: unknown;
  let given: unknown;

  const bytes = (start: number, length: number) =>
    new Uint8Array(memory.buffer, start >>> 0, length >>> 0);
  const text = (start: number, length: number) => decoder.decode(bytes(start, length));
  /** Runs a callback and returns whether that worked. */
  const run = (id: number, ...args: unknown[]) => {
    try {
      functions.get(id)!(...args);
      return true;
    } catch (error) {
      thrown = error;
      return false;
    }
  };
  const { exports } = await WebAssembly.instantiate(module, {
    js: {
      // If a callback threw, this is only the Rust code's word for it.
      fail: (start: number, length: number) => (thrown ??= new Error(text(start, length))),
      give_flag: (value: number) => (given = value !== 0),
      give_text: (start: number, length: number) => (given = text(start, length)),
      give_bytes: (start: number, length: number) => (given = bytes(start, length).slice()),
      give_floats: (start: number, count: number) =>
        (given = new Float64Array(bytes(start, count * 8).slice().buffer)),
      call: (id: number) => run(id),
      call_read: (id: number, offset: number, start: number, length: number) =>
        run(id, offset, bytes(start, length)),
      call_bytes: (id: number, start: number, length: number) => run(id, bytes(start, length)),
      call_text: (id: number, start: number, length: number, number: number) =>
        run(id, text(start, length), number),
      release: (id: number) => functions.delete(id),
    },
  });
  // SAFETY: `js_core` exports the memory and functions that take only numbers.
  const { memory, alloc, ...rust } = exports as WasmCore &
    Record<string, (...args: number[]) => number>;

  /** The number for an argument. Rust frees what it refers to. */
  const lower = (value: unknown): number => {
    if (typeof value === "number") return value;
    if (typeof value === "boolean") return Number(value);
    if (value instanceof Instance) return take(value.handle);
    if (typeof value === "function") {
      // SAFETY: the declared types only take callbacks here.
      functions.set(++lastFunction, value as () => void);
      return lastFunction;
    }
    // Reuse byte views on the parser hot path. Wider arrays must be copied as raw bytes.
    const array = typeof value === "string" ? encoder.encode(value) : (value as ArrayBufferView);
    const source =
      array instanceof Uint8Array
        ? array
        : new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    const start = alloc!(source.length) >>> 0;
    bytes(start + 8, source.length).set(source);
    return start;
  };
  const call = (name: string, args: unknown[]) => {
    try {
      const value = rust[name]!(...args.map(lower));
      if (thrown !== undefined) throw thrown;
      return given ?? value;
    } finally {
      thrown = given = undefined;
    }
  };

  const core: Record<string, unknown> = { memory };
  const names = Object.keys(rust);
  for (const name of names) {
    // "crc32" is a function, and "TarStream.new" the constructor of a class.
    if (!name.includes(".")) core[name] = (...args: unknown[]) => call(name, args);
    if (!name.endsWith(".new")) continue;
    const type = name.slice(0, -"new".length);
    const free = rust[`${type}free`]!;
    const Type = class extends Instance {
      constructor(...args: unknown[]) {
        // SAFETY: a constructor returns the address of the new object.
        super({ address: call(name, args) as number, free });
      }
    };
    for (const method of names.filter((other) => other.startsWith(type))) {
      const short = method.slice(type.length);
      if (short === "new" || short === "free") continue;
      Object.defineProperty(Type.prototype, short, {
        value(this: Instance, ...args: unknown[]) {
          return call(method, [this.handle.address, ...args]);
        },
      });
    }
    core[type.slice(0, -1)] = Type;
  }
  // SAFETY: `scripts/wasm-build.mjs` checks that `T` names all of these exports.
  return core as T;
}
