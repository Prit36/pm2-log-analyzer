export type StoreApi<T> = {
  getState: () => T;
  setState: (patch: Partial<T> | ((state: T) => Partial<T>)) => void;
  subscribe: (listener: (next: T, prev: T) => void) => void;
};

type Persist<T> = {
  name: string;
  partialize?: (state: T) => Partial<T>;
  merge?: (saved: unknown, current: T) => T;
};

/** A synchronous store; `persist` keeps part of its state in localStorage. */
export function createStore<T extends object>(
  init: (set: StoreApi<T>["setState"], get: () => T) => T,
  persist?: Persist<T>,
): StoreApi<T> {
  let state: T;
  const listeners: ((next: T, prev: T) => void)[] = [];
  const save = persist && saver(persist);
  const getState = () => state;
  const setState: StoreApi<T>["setState"] = (patch) => {
    const prev = state;
    state = { ...prev, ...(patch instanceof Function ? patch(prev) : patch) };
    save?.(state);
    for (const listener of listeners) listener(state, prev);
  };
  state = init(setState, getState);
  if (persist) {
    const saved = load(persist.name);
    if (saved) state = persist.merge?.(saved, state) ?? { ...state, ...saved };
  }
  return { getState, setState, subscribe: (listener) => void listeners.push(listener) };
}

// `{ state, version }` is the format earlier versions of the app saved.
function saver<T>({ name, partialize }: Persist<T>): (state: T) => void {
  let saved: string | undefined;
  return (state) => {
    const text = JSON.stringify({ state: partialize?.(state) ?? state, version: 0 });
    if (text === saved) return;
    saved = text;
    try {
      localStorage.setItem(name, text);
    } catch {
      // Storage is full or blocked: the setting lasts until the page closes.
    }
  };
}

function load(name: string): object | undefined {
  try {
    return JSON.parse(localStorage.getItem(name) ?? "null")?.state;
  } catch {
    return undefined;
  }
}
