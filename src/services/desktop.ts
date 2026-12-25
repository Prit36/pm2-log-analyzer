/** Messages between the page and the desktop window (`desktop/src/shell.rs`). */

interface HostRequest<T> {
  id: number;
  cmd: string;
  args: T;
}

type HostMessage =
  | { id: number; ok: true; value: never }
  | { id: number; ok: false; value: string }
  | { event: "native-progress"; payload: NativeProgressPayload };

/** WebView2 adds this object to every page it shows; browsers do not have it. */
export interface DesktopHost {
  postMessage: <T>(message: HostRequest<T>) => void;
  postMessageWithAdditionalObjects: <T>(message: HostRequest<T>, files: FileList) => void;
  addEventListener: (type: "message", listener: (event: MessageEvent<HostMessage>) => void) => void;
}

/** `ProgressEvent` in `desktop/src/import.rs`. */
export type NativeProgressPayload = {
  processed: number;
  total: number;
  percent: number;
};

type PendingCall = { resolve: (value: never) => void; reject: (reason: string) => void };

const host = window.chrome?.webview;
const pending = new Map<number, PendingCall>();
const progressListeners = new Set<(progress: NativeProgressPayload) => void>();
let lastId = 0;

host?.addEventListener("message", ({ data }) => {
  if ("event" in data) {
    for (const listener of progressListeners) listener(data.payload);
    return;
  }
  const call = pending.get(data.id);
  pending.delete(data.id);
  if (data.ok) call?.resolve(data.value);
  else call?.reject(data.value);
});

function call<T>(send: (host: DesktopHost, id: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!host) {
      reject("The desktop window is not available");
      return;
    }
    const id = ++lastId;
    pending.set(id, { resolve, reject });
    send(host, id);
  });
}

/** Run a Rust command; rejects with its error message. */
export function invoke<T, A = object>(cmd: string, args?: A): Promise<T> {
  return call((target, id) => target.postMessage({ id, cmd, args: args ?? {} }));
}

/** Returns the function that stops listening. */
export function listenProgress(listener: (progress: NativeProgressPayload) => void): () => void {
  progressListeners.add(listener);
  return () => progressListeners.delete(listener);
}

/** Report the disk paths of files and folders dropped anywhere on the window. */
export function onPathsDropped(listener: (paths: string[]) => void): void {
  const intercept = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const { files } = event.dataTransfer;
    if (event.type !== "drop" || files.length === 0) return;
    // Pages cannot read a file's path, but WebView2 gives it to the host.
    void call<string[]>((target, id) =>
      target.postMessageWithAdditionalObjects({ id, cmd: "dropped_paths", args: {} }, files),
    ).then(listener);
  };
  for (const type of ["dragenter", "dragover", "drop"] as const) {
    window.addEventListener(type, intercept, { capture: true });
  }
}
