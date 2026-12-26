/**
 * Imports made-up logs into the real app in a headless browser and compares every report, drawer
 * and Excel file with `golden.json`. The `desktop` target runs the page with the desktop
 * app's Rust code instead of the workers.
 *
 * node tests/contract/reports.mjs browser|desktop [--dump <folder>] [<log or archive>…]
 *
 * With files of your own, it imports each of them instead and only writes the dump, which another
 * run can be compared with.
 */
import { readFileSync } from "node:fs";
import { createServer } from "vite";
import { launch } from "../../scripts/bench/browser.mjs";
import { connectDesktop, DESKTOP_URL } from "./desktop.mjs";
import { checkRecovery } from "./recovery.mjs";
import { finish, options } from "./golden.mjs";
import { IMPORTS, VIEWED, VIEWS } from "./scenarios.mjs";
import { unzipEntries } from "./unzip.mjs";

const { target, files, folder, steps } = options();
const server = await createServer({
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
});
await server.listen();
const [local] = server.resolvedUrls.local;
const { page, close } = await launch([
  `--host-resolver-rules=MAP ${new URL(DESKTOP_URL).host} ${new URL(local).host}`,
]);
page.timeout = 300_000;
const problems = [];
page.onError((message) => {
  problems.push(message);
  console.error(message);
});
await page.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
await page.send("Emulation.setLocaleOverride", { locale: "en-US" });
const desktop = target === "desktop" ? await connectDesktop(page) : null;
const url = desktop ? DESKTOP_URL : local;

/** Calls a function of `driver.ts` in the page. */
const drive = (name, ...args) =>
  page.evaluate(
    `import("/tests/contract/driver.ts").then((driver) => driver.${name}(...${JSON.stringify(args)}))`,
  );

/** Opens the app as on the first day: no settings, nothing loaded. */
async function open() {
  // Without the last page, whose timers could still save its settings.
  await page.goto("about:blank");
  await page.send("Storage.clearDataForOrigin", {
    origin: new URL(url).origin,
    storageTypes: "all",
  });
  desktop?.restart();
  await page.goto(url);
}

/** Returns the message that the app shows after the step. */
async function run(step) {
  if (step.mode) await drive("chooseDashboard", step.mode);
  if (step.paste) return drive("paste", step.paste, readFileSync(folder(step.file), "utf8"));
  if (step.clear) return drive("clear", step.clear);
  const paths = step.files.map((file) => folder(file));
  if (desktop) {
    if (step.cancel) desktop.hold();
    return drive("loadPaths", paths, step);
  }
  await drive("openPicker");
  await page.setInputFiles("#contract-files", paths);
  return drive(step.beforeWarmUp ? "loadBeforeWarmUp" : "load", step);
}

const reports = {};
try {
  if (!desktop && files.length === 0) await checkRecovery(page, open, run, drive);
  for (const [name, parts] of Object.entries(steps(IMPORTS))) {
    console.error(name);
    // Idle work is what warms the parsers up; `loadBeforeWarmUp` does that later.
    const { identifier } = await page.send("Page.addScriptToEvaluateOnNewDocument", {
      source: parts.some((part) => part.beforeWarmUp) ? "requestIdleCallback = () => 0" : "",
    });
    await open();
    const messages = [];
    for (const part of parts) messages.push((await run(part)) ?? null);
    const report = { messages, ...(await drive("loaded")) };
    if (name === VIEWED && files.length === 0) {
      report.details = await drive("details");
      for (const [mode, views] of Object.entries(VIEWS)) {
        report[mode].views = {};
        for (const [view, filters] of Object.entries(views)) {
          report[mode].views[view] = await drive("view", mode, filters);
        }
      }
      report.workbooks = {};
      for (const mode of Object.keys(VIEWS)) {
        await drive("view", mode, {});
        report.workbooks[mode] = unzipEntries(Buffer.from(await drive("workbook", mode), "base64"));
      }
    }
    reports[name] = report;
    await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  }
} finally {
  desktop?.stop();
  await close();
  await server.close();
}
finish(target, reports, problems);
