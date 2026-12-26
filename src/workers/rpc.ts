/** Calls between a thread and the workers it starts. */

import { errorMessage } from "../utils/errors";

type Call = { id: number; name: string; args: unknown[] };
type Answer = { id: number } & ({ value: unknown } | { error: string });
type Message = Answer | { event: unknown } | { failure: string };

type Method = (...args: never[]) => unknown;

/** The methods of `T`, answered by another thread or later. */
export type Remote<T> = {
  [Name in keyof T as T[Name] extends Method ? Name : never]: T[Name] extends (
    ...args: infer Args
  ) => infer Result
    ? (...args: Args) => Promise<Awaited<Result>>
    : never;
};

const moved = new WeakMap<object, Transferable[]>();

/** Marks what `value` holds to be moved to the other thread instead of copied. */
export function transfer<T extends object>(value: T, objects: Transferable[]): T {
  moved.set(value, objects);
  return value;
}

const movedIn = (value: unknown) => (value instanceof Object ? (moved.get(value) ?? []) : []);

/** An object whose every method passes its name and arguments to `run`. */
function remote<T>(run: (name: string, args: unknown[]) => Promise<unknown>): Remote<T> {
  // SAFETY: every name gives a function, and the type only has the names of real methods.
  return new Proxy({} as Remote<T>, {
    // With a `then`, `await` would take the object for a promise.
    get: (_, name) =>
      name === "then" ? undefined : (...args: unknown[]) => run(String(name), args),
  });
}

/** For a call that nobody waits for yet: if it fails, a later one that is awaited does too. */
export function tell(call: Promise<unknown>): void {
  call.catch(() => {});
}

function callOn(target: object, name: string, args: unknown[]): unknown {
  // SAFETY: the callers know `target` as a `Remote`, which only has its methods.
  return (target as Record<string, (...args: unknown[]) => unknown>)[name]!(...args);
}

/** Lets the calls of asynchronous methods wait for the ones before. */
export function inOrder<T extends object>(target: T): Remote<T> {
  let last: Promise<unknown> = Promise.resolve();
  return remote((name, args) => {
    const answer = last.then(() => callOn(target, name, args));
    last = answer.catch(() => {});
    return answer;
  });
}

// The page's types also describe a window, which posts messages in another way.
declare const self: {
  onmessage: (event: MessageEvent<Call>) => void;
  postMessage: (message: Message, transfer: Transferable[]) => void;
};

/** Lets the thread that started this worker call the methods of `target`, once it is there. */
export function serve(target: object | Promise<object>): void {
  self.onmessage = async ({ data: { id, name, args } }) => {
    try {
      const value = await callOn(await target, name, args);
      self.postMessage({ id, value }, movedIn(value));
    } catch (error) {
      self.postMessage({ id, error: errorMessage(error) }, []);
    }
  };
}

/** Tells the thread that started this worker something that it did not ask for. */
export function notify(event: unknown): void {
  self.postMessage({ event }, movedIn(event));
}

/** The worker has lost state and can no longer answer even unrelated calls. */
export function failWorker(failure: string): void {
  self.postMessage({ failure }, []);
}

/** A worker that serves a `T` and notifies of `Event`s. */
export class WorkerThread<T, Event = never> {
  readonly call: Remote<T>;
  onEvent: (event: Event) => void = () => {};
  /** Called once if this thread crashes. Ending it deliberately is silent. */
  onFailure?: () => void;
  readonly #worker: Worker;
  readonly #waiting = new Map<number, PromiseWithResolvers<unknown>>();
  #lastId = 0;
  /** Why the worker cannot be used any more. */
  #failure: Error | undefined;

  constructor(worker: Worker) {
    this.#worker = worker;
    const crash = (message: string) => {
      if (this.#failure) return;
      this.#fail(message);
      this.onFailure?.();
    };
    worker.onmessage = ({ data }: MessageEvent<Message>) => {
      if ("failure" in data) return crash(data.failure);
      if ("event" in data) {
        // SAFETY: the worker only notifies of the events its type declares.
        this.onEvent(data.event as Event);
        return;
      }
      const call = this.#waiting.get(data.id);
      this.#waiting.delete(data.id);
      if ("error" in data) call?.reject(new Error(data.error));
      else call?.resolve(data.value);
    };
    worker.onerror = (event) => {
      if (this.onFailure) event.preventDefault();
      crash(event.message || "A worker could not be started");
    };
    worker.onmessageerror = () => crash("A worker reply could not be read");
    this.call = remote((name, args) => {
      if (this.#failure) return Promise.reject(this.#failure);
      const id = ++this.#lastId;
      const answer = Promise.withResolvers<unknown>();
      this.#waiting.set(id, answer);
      worker.postMessage({ id, name, args } satisfies Call, args.flatMap(movedIn));
      return answer.promise;
    });
  }

  /** Whether the worker cannot be used any more. */
  get hasFailed(): boolean {
    return this.#failure !== undefined;
  }

  /** Stops the worker, whatever it does. */
  end(): void {
    this.#fail("The worker was ended");
  }

  #fail(message: string) {
    this.#failure ??= new Error(message);
    this.#worker.terminate();
    for (const call of this.#waiting.values()) call.reject(this.#failure);
    this.#waiting.clear();
  }
}
