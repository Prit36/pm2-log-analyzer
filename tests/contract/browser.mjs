/**
 * Imports made-up logs into the real app in a headless browser and compares every report, drawer
 * and Excel file with `golden/browser.json`.
 *
 * node tests/contract/browser.mjs [--update] [--dump <folder>] [<log or archive>…]
 *
 * With files of your own, it imports each of them instead and only writes the dump, which another
 * run can be compared with.
 */
import { unzipEntries } from "./unzip.mjs";
import { launch } from "../../scripts/bench/browser.mjs";
import { createServer } from "vite";
import { finish, options } from "./golden.mjs";
import { IMPORTS, VIEWED, VIEWS } from "./scenarios.mjs";

const { files, folder, steps } = options();
const server = await createServer({ logLevel: "error", server: { port: 0, strictPort: false } });
await server.listen();
const [url] = server.resolvedUrls.local;
const { page, close } = await launch();
page.timeout = 300_000;
const problems = [];
page.onError((message) => problems.push(message));
await page.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
await page.send("Emulation.setLocaleOverride", { locale: "en-US" });

/** Calls a function of `driver.ts` in the page. */
const drive = (name, ...args) =>
  page.evaluate(
    `import("/tests/contract/driver.ts").then((driver) => driver.${name}(...${JSON.stringify(args)}))`,
  );

const reports = {};
try {
  for (const [name, parts] of Object.entries(steps(IMPORTS))) {
    console.error(name);
    // Idle work is what warms the parsers up; `loadBeforeWarmUp` does that later.
    const { identifier } = await page.send("Page.addScriptToEvaluateOnNewDocument", {
      source: parts.some((part) => part.beforeWarmUp) ? "requestIdleCallback = () => 0" : "",
    });
    // Without the last page, whose timers could still save its settings.
    await page.goto("about:blank");
    await page.send("Storage.clearDataForOrigin", {
      origin: new URL(url).origin,
      storageTypes: "all",
    });
    await page.goto(url);
    for (const part of parts) {
      await drive("openPicker");
      await page.setInputFiles(
        "#contract-files",
        part.files.map((file) => folder(file)),
      );
      if (part.beforeWarmUp) await drive("loadBeforeWarmUp");
      else await drive("load", part.append ?? false);
    }
    const report = await drive("loaded");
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
        await page.evaluate(
          `import("/src/store/appModeStore.ts").then(({ appModeStore }) => appModeStore.getState().setMode(${JSON.stringify(mode)}))`,
        );
        await drive("view", mode, {});
        report.workbooks[mode] = unzipEntries(Buffer.from(await drive("workbook", mode), "base64"));
      }
    }
    reports[name] = report;
    await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  }
} finally {
  await close();
  await server.close();
}
finish("browser", reports, problems);
