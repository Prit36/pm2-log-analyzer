/**
 * Turns a page of the headless browser into the desktop app: gives it the object that WebView2
 * adds, and passes its messages to the app's own Rust code, which runs without its window.
 */
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** The page's address in the real app. Its payload server answers no other. */
export const DESKTOP_URL = "http://tauri.localhost/";

/** Runs in the page before its own scripts. */
function addWebView() {
  const listeners = [];
  window.chrome = Object.assign(window.chrome ?? {}, {
    webview: {
      postMessage: (message) => window.toDesktop(JSON.stringify(message)),
      addEventListener: (_type, listener) => listeners.push(listener),
    },
  });
  window.fromDesktop = (data) => {
    for (const listener of listeners) listener({ data });
  };
}

/** Builds the app without its window, and starts it for the page. */
export async function connectDesktop(page) {
  const cargo = ["build", "--release", "-p", "app", "--example", "headless"];
  const { executable } = execFileSync("cargo", [...cargo, "--message-format=json"], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "inherit"],
  })
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .findLast((message) => message.executable);

  let app = null;
  page.on("Runtime.bindingCalled", ({ payload }) => app.stdin.write(`${payload}\n`));
  await page.send("Runtime.addBinding", { name: "toDesktop" });
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${addWebView})()` });
  return {
    restart() {
      app?.kill();
      app = spawn(executable, { stdio: ["pipe", "pipe", "inherit"] });
      createInterface(app.stdout).on("line", (message) => {
        page.evaluate(`fromDesktop(${message})`).catch(() => {});
      });
    },
    /** Keeps the next import from being done before it is cancelled. */
    hold: () => app.stdin.write("hold\n"),
    stop: () => app?.kill(),
  };
}
