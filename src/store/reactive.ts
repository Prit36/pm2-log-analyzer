import { createSignal } from "solid-js";
import type { StoreApi } from "zustand/vanilla";

/**
 * A read-only reactive view of a store: one signal per top-level state key, fed by the
 * store's subscription. Reading `view.key` inside JSX, a memo or an effect tracks only that
 * key, so a store update touches the DOM bound to the keys that changed and nothing else.
 *
 * The store stays the synchronous source of truth for the worker and native glue: Solid
 * signal writes become readable only after the microtask flush, while `store.getState()`
 * reflects a `setState` immediately. Action functions are exposed as-is.
 */
export function reactive<T extends object>(store: StoreApi<T>): Readonly<T> {
  const initial = store.getState();
  const view = {};
  const setters = new Map<keyof T, (state: T) => void>();
  for (const name of Object.keys(initial)) {
    // SAFETY: `name` comes from Object.keys of the state object itself.
    const key = name as keyof T;
    const value = initial[key];
    if (value instanceof Function) {
      Object.defineProperty(view, key, { value, enumerable: true });
      continue;
    }
    // ownedWrite: the store may be written from any scope; this signal only mirrors it.
    const [read, write] = createSignal<unknown>(value, { ownedWrite: true });
    setters.set(key, (state) => write(() => state[key]));
    Object.defineProperty(view, key, { get: read, enumerable: true });
  }
  store.subscribe((next, prev) => {
    for (const [key, set] of setters) if (!Object.is(next[key], prev[key])) set(next);
  });
  // SAFETY: every key of T was defined on `view` above, as a getter or the action itself.
  return view as Readonly<T>;
}

/** Equality for memos that return small records: equal when every own value is identical. */
export function shallowEqual<T extends object>(a: T, b: T): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    // SAFETY: `key` comes from Object.keys of `a`, which has the same shape as `b`.
    const k = key as keyof T;
    if (!Object.is(a[k], b[k])) return false;
  }
  return true;
}
