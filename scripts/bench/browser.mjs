/**
 * Starts a Chromium browser and drives its page over the DevTools protocol.
 * Set BENCH_BROWSER to the path of a browser to use that one.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, globSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

/** The newest headless build that Playwright installed, or else Edge or Chrome. */
function findBrowser() {
  const { env, platform } = process;
  const cache =
    platform === "win32"
      ? join(env.LOCALAPPDATA ?? "", "ms-playwright")
      : join(homedir(), platform === "darwin" ? "Library/Caches" : ".cache", "ms-playwright");
  const builds = globSync("chromium_headless_shell-*/*/{chrome-,}headless{-,_}shell{.exe,}", {
    cwd: cache,
  });
  const version = (path) => Number(/-(\d+)/.exec(path)[1]);
  const path = [
    env.BENCH_BROWSER,
    ...builds.sort((a, b) => version(b) - version(a)).map((build) => join(cache, build)),
    join(env["ProgramFiles(x86)"] ?? "", "Microsoft/Edge/Application/msedge.exe"),
    join(env.ProgramFiles ?? "", "Google/Chrome/Application/chrome.exe"),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].find((candidate) => candidate && existsSync(candidate));
  if (!path) throw new Error("No Chromium browser found: set BENCH_BROWSER to the path of one");
  return path;
}

/** Opens an empty page in a new browser without a window and with a profile of its own. */
export async function launch(more = []) {
  const profile = mkdtempSync(join(tmpdir(), "log-bench-"));
  const flags = [
    "--headless",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-dev-shm-usage",
    "--enable-precise-memory-info",
    ...more,
    "about:blank",
  ];
  const child = spawn(findBrowser(), flags, { stdio: ["ignore", "ignore", "pipe"] });
  const exited = new Promise((done) => child.once("close", done));
  const stop = async () => {
    const timer = setTimeout(() => child.kill(), 10_000);
    await exited;
    clearTimeout(timer);
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  try {
    const page = await Page.connect(await debuggingAddress(child));
    // The connection ends before the answer arrives.
    const close = () => Promise.all([page.send("Browser.close").catch(() => {}), stop()]);
    return { page, pid: child.pid, close };
  } catch (error) {
    child.kill();
    await stop();
    throw error;
  }
}

async function debuggingAddress(child) {
  child.once("error", (error) => child.stderr.destroy(error));
  for await (const line of createInterface(child.stderr)) {
    const address = /^DevTools listening on ws:\/\/([^/]+)/.exec(line)?.[1];
    if (address) {
      // The browser would block if nobody read the rest.
      child.stderr.resume();
      return `http://${address}`;
    }
  }
  throw new Error("The browser ended before it could be reached");
}

export class Page {
  /** How long to wait for something on the page, in milliseconds. */
  timeout = 30_000;
  #socket;
  #calls = new Map();
  #listeners = new Map();
  #lastId = 0;

  /** `address`: where the browser or a WebView2 app listens for debuggers. */
  static async connect(address) {
    for (let tries = 0; tries < 120; tries++) {
      const targets = await fetch(`${address}/json`)
        .then((response) => response.json())
        .catch(() => []);
      const target = targets.find(({ type, url }) => type === "page" && /^(http|about)/.test(url));
      if (target) return new Page().#open(target.webSocketDebuggerUrl);
      await new Promise((done) => setTimeout(done, 250));
    }
    throw new Error(`No page found at ${address}`);
  }

  async #open(url) {
    this.#socket = new WebSocket(url);
    this.#socket.onmessage = ({ data }) => this.#receive(JSON.parse(data));
    await new Promise((done, fail) => {
      this.#socket.onopen = done;
      this.#socket.onerror = () => fail(new Error(`Could not connect to ${url}`));
    });
    this.#socket.onclose = ({ code, reason }) => {
      for (const { fail } of this.#calls.values()) {
        fail(new Error(`The connection to the page ended (${code}) ${reason}`));
      }
      this.#calls.clear();
    };
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    return this;
  }

  #receive({ id, method, params, result, error }) {
    if (id) {
      const { done, fail } = this.#calls.get(id);
      this.#calls.delete(id);
      if (error) fail(new Error(error.message));
      else done(result);
    } else {
      for (const listener of this.#listeners.get(method) ?? []) listener(params);
    }
  }

  /** Calls a method of the DevTools protocol. */
  send(method, params = {}) {
    return new Promise((done, fail) => {
      if (this.#socket.readyState !== WebSocket.OPEN) throw new Error("The page is closed");
      const id = ++this.#lastId;
      this.#calls.set(id, { done, fail });
      this.#socket.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Listens for an event of the DevTools protocol. */
  on(event, listener) {
    this.#listeners.set(event, [...(this.#listeners.get(event) ?? []), listener]);
  }

  onError(listener) {
    this.on("Runtime.exceptionThrown", ({ exceptionDetails: { exception, text } }) =>
      listener(exception?.description ?? text),
    );
  }

  onConsole(listener) {
    this.on("Runtime.consoleAPICalled", ({ type, args }) =>
      listener(type, args.map((arg) => arg.value ?? arg.description ?? "").join(" ")),
    );
  }

  close() {
    this.#socket.close();
  }

  async goto(url) {
    const loaded = new Promise((done) => this.on("Page.loadEventFired", done));
    const { errorText } = await this.send("Page.navigate", { url });
    if (errorText) throw new Error(`${url}: ${errorText}`);
    await loaded;
  }

  async #run(code, options) {
    const { result, exceptionDetails: problem } = await this.send("Runtime.evaluate", {
      expression: code,
      awaitPromise: true,
      ...options,
    });
    if (problem) throw new Error(problem.exception?.description ?? problem.text);
    return result;
  }

  /** The result of code, or of a function of this script, that runs in the page. */
  async evaluate(code, argument) {
    const source = typeof code === "function" ? `(${code})(${JSON.stringify(argument)})` : code;
    return (await this.#run(source, { returnByValue: true })).value;
  }

  /** Asks `test` again with each frame until it gives something. */
  async waitForFunction(test, argument, timeout = this.timeout) {
    await this.evaluate(`new Promise((done, fail) => {
      const end = performance.now() + ${timeout};
      const look = () => {
        if ((${test})(${JSON.stringify(argument)})) done();
        else if (performance.now() > end) fail(new Error("Waited too long for " + ${JSON.stringify(`${test} with ${JSON.stringify(argument)}`)}));
        else requestAnimationFrame(look);
      };
      look();
    })`);
  }

  /** Waits until the page has the element, and unless `attached` is enough, shows it. */
  async waitForSelector(selector, { attached = false, timeout } = {}) {
    await this.waitForFunction(
      ([wanted, hiddenToo]) => {
        const element = document.querySelector(wanted);
        return element && (hiddenToo || element.checkVisibility({ visibilityProperty: true }));
      },
      [selector, attached],
      timeout,
    );
  }

  async click(selector) {
    await this.waitForSelector(selector);
    await this.evaluate((wanted) => document.querySelector(wanted).click(), selector);
  }

  /** Changes a form field as a user would. */
  async fill(selector, value) {
    await this.waitForSelector(selector);
    await this.evaluate(
      ([wanted, next]) => {
        const field = document.querySelector(wanted);
        field.value = next;
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.dispatchEvent(new Event("change", { bubbles: true }));
      },
      [selector, value],
    );
  }

  async setInputFiles(selector, paths) {
    await this.waitForSelector(selector, { attached: true });
    const { objectId } = await this.#run(`document.querySelector(${JSON.stringify(selector)})`);
    const files = [paths].flat().map((path) => resolve(path));
    await this.send("DOM.setFileInputFiles", { objectId, files });
  }

  /** What the browser counts for this page, such as `JSHeapUsedSize`. */
  async metrics() {
    await this.send("Performance.enable");
    const { metrics } = await this.send("Performance.getMetrics");
    return Object.fromEntries(metrics.map(({ name, value }) => [name, value]));
  }
}

const LIST_PROCESSES =
  'Get-CimInstance Win32_Process | % { "$($_.ProcessId) $($_.ParentProcessId) $($_.WorkingSetSize)" }';

/** Memory of a process and all that it started, or `null` if that is unknown. */
export async function processTreeMB(root) {
  const windows = process.platform === "win32";
  const [command, args] = windows
    ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", LIST_PROCESSES]]
    : ["ps", ["-eo", "pid=,ppid=,rss="]];
  const table = await promisify(execFile)(command, args, { windowsHide: true }).catch(() => null);
  if (!table) return null;
  const rows = table.stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const tree = new Set([root]);
  for (let size = 0; size < tree.size;) {
    size = tree.size;
    for (const [id, parent] of rows) if (tree.has(parent)) tree.add(id);
  }
  const memory = rows.filter(([id]) => tree.has(id)).reduce((sum, row) => sum + row[2], 0);
  return memory > 0 ? memory / (windows ? 1024 * 1024 : 1024) : null;
}
