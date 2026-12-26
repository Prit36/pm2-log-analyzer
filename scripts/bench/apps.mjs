/** Starts the app for a benchmark, in a browser or as the desktop program. */
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { preview } from "vite";
import { launch, Page } from "./browser.mjs";

const FILE_INPUT = '[data-testid="log-file-input"]';

/** Each `open` starts the app anew. `give` has it import files. */
export async function browserApp() {
  const server = await preview({ logLevel: "error", preview: { host: "127.0.0.1", port: 0 } });
  return {
    async open() {
      const { page, pid, close } = await launch();
      await page.goto(server.resolvedUrls.local[0]);
      await page.waitForSelector(FILE_INPUT, { attached: true });
      return { page, pid, close, give: (paths) => page.setInputFiles(FILE_INPUT, paths) };
    },
    close: () => server.close(),
  };
}

export function desktopApp(exe) {
  return {
    async open() {
      const profile = mkdtempSync(join(tmpdir(), "log-bench-"));
      const port = await freePort();
      const child = spawn(exe, {
        stdio: "ignore",
        env: {
          ...process.env,
          WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
          WEBVIEW2_USER_DATA_FOLDER: profile,
        },
      });
      const exited = once(child, "exit");
      const close = async () => {
        // WebView2's processes, too.
        execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
        await exited;
        await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      };
      try {
        const page = await Page.connect(`http://127.0.0.1:${port}`, /^http/);
        await offerUpload(page);
        const give = (paths) =>
          page.evaluate((all) => {
            dispatchEvent(new Event("change"));
            void window.__nativeUpload(all);
          }, paths);
        return { page, pid: child.pid, close, give };
      } catch (error) {
        await close();
        throw error;
      }
    },
    close() {},
  };
}

/** The app takes files from a script only if this is set when it starts. */
async function offerUpload(page) {
  const source = 'localStorage.setItem("pm2-native-bench", "1")';
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source });
  await page.send("Page.reload");
  for (let tries = 0; tries < 120; tries++) {
    // Fails while the page loads.
    const isReady = await page.evaluate("Boolean(window.__nativeUpload)").catch(() => false);
    if (isReady) return;
    await sleep(250);
  }
  throw new Error("The desktop app does not offer __nativeUpload");
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}
