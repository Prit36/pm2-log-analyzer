/** Messages between the page and the desktop window (`desktop/src/shell.rs`). */

type Request = { id: number; cmd: string; args: object };
type Message =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; value: string }
  | { event: "native-progress"; payload: { percent: number } };

/** WebView2 adds this object to every page it shows; browsers do not have it. */
type DesktopHost = {
  postMessage: (message: Request) => void;
  postMessageWithAdditionalObjects: (message: Request, objects: FileList) => void;
  addEventListener: (type: "message", listener: (event: MessageEvent<Message>) => void) => void;
};

declare global {
  interface Window {
    chrome?: { webview?: DesktopHost };
  }
}

const host = window.chrome?.webview;
const pending = new Map<number, PromiseWithResolvers<unknown>>();
let lastId = 0;
let listener: (percent: number) => void = () => {};

host?.addEventListener("message", ({ data }) => {
  if ("event" in data) return listener(data.payload.percent);
  const call = pending.get(data.id);
  pending.delete(data.id);
  if (data.ok) call?.resolve(data.value);
  else call?.reject(new Error(data.value));
});

/** Runs a command of `desktop/src/commands.rs`; `files` go with it as they are. */
export function invoke<T>(cmd: string, args: object = {}, files?: FileList): Promise<T> {
  if (!host) return Promise.reject(new Error("The desktop window is not available"));
  const id = ++lastId;
  const answer = Promise.withResolvers<unknown>();
  pending.set(id, answer);
  if (files) host.postMessageWithAdditionalObjects({ id, cmd, args }, files);
  else host.postMessage({ id, cmd, args });
  // SAFETY: the callers name what the command returns.
  return answer.promise as Promise<T>;
}

/** Reports how much of the running import is parsed, to one listener. */
export function onProgress(newListener: (percent: number) => void): void {
  listener = newListener;
}
