/**
 * Times how fast the app shows the logs in files, and new reports when the filters change:
 *
 *   pnpm bench <files…> [--target browser|native|both] [--runs 3] [--note "why"]
 *              [--exe <path of the desktop app>] [--skip-build] [--no-history]
 *
 * The files can be logs of any kind and archives, and are imported together. Each run starts the
 * app anew. The results are added to `history.json`, which `pnpm journey` draws.
 */
import { execSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { browserApp, desktopApp } from "./apps.mjs";
import { watchMemory } from "./memory.mjs";

const HISTORY = join(import.meta.dirname, "history.json");
const IMPORT_TIMEOUT = 15 * 60_000;
const MB = 1024 * 1024;

const { values: options, positionals } = parseArgs({
  // pnpm passes the "--" on that some put before the options.
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  allowPositionals: true,
  options: {
    target: { type: "string", default: "browser" },
    runs: { type: "string", default: "3" },
    note: { type: "string" },
    exe: { type: "string", default: "desktop/target/release/app.exe" },
    "skip-build": { type: "boolean", default: false },
    "no-history": { type: "boolean", default: false },
  },
});
const runs = Number(options.runs);
const targets = options.target === "both" ? ["browser", "native"] : [options.target];
if (
  positionals.length === 0 ||
  !(runs >= 1) ||
  targets.some((it) => it !== "browser" && it !== "native")
) {
  console.error(
    'Usage: pnpm bench <files…> [--target browser|native|both] [--runs 3] [--note "…"]',
  );
  process.exit(1);
}
const paths = positionals.map((path) => resolve(path));
const inputs = paths.map((path) => ({ name: basename(path), bytes: statSync(path).size }));

const click = (selector) => (page) => page.click(selector);
const fill = (id, value) => (page) => page.fill(`[data-testid="${id}"]`, value);

/** Changes of the filters that need a new report. */
const FILTER_CHANGES = {
  pm2: [fill("filter-status", "2xx"), fill("filter-status", "all"), fill("filter-min-ms", "50")],
  mongo: [
    click('[data-testid="mongo-filter-plan-collscan"]'),
    click('[data-testid="mongo-filter-plan-all"]'),
    click('[data-testid="mongo-filter-duration-500"]'),
  ],
  nginx: [
    click('[data-testid="nginx-filter-status"] [aria-label="5xx"]'),
    click('[data-testid="nginx-filter-status"] [aria-label="All status"]'),
  ],
};

/** Runs in the page: notes when the next import starts and is on the screen. */
function watchImport() {
  const probe = { startedAt: 0, readyAt: 0, longestFrameMs: 0 };
  window.__probe = probe;
  delete window.__BENCH__;
  const start = () => (probe.startedAt = performance.now());
  addEventListener("change", start, { capture: true, once: true });
  let last = performance.now();
  let isDone = false;
  const frame = () => {
    const now = performance.now();
    if (probe.startedAt > 0) probe.longestFrameMs = Math.max(probe.longestFrameMs, now - last);
    last = now;
    // The frame after the one that painted the dashboard.
    if (isDone) probe.readyAt = now;
    else requestAnimationFrame(frame);
    isDone = window.__BENCH__ !== undefined;
  };
  requestAnimationFrame(frame);
}

async function importFiles({ page, pid, give }) {
  const errors = [];
  page.onError((message) => errors.push(message));
  const memory = await watchMemory(pid);
  await page.evaluate(watchImport);
  await give(paths);
  await page.waitForFunction(() => window.__probe.readyAt > 0, undefined, IMPORT_TIMEOUT);
  const { before, peak, after } = memory.stop();
  const { probe, bench, phases, message } = await page.evaluate(() => ({
    probe: window.__probe,
    bench: window.__BENCH__,
    phases: performance.getEntriesByType("measure").map(({ name, duration }) => [name, duration]),
    message: document.querySelector('[data-testid="toast"]')?.textContent,
  }));
  const kinds = Object.keys(bench.loaded);
  if (errors.length > 0) throw new Error(errors.join("\n"));
  if (kinds.length === 0) throw new Error(`Nothing was imported: ${message}`);
  const measures = {
    phases: Object.fromEntries(phases),
    uiReadyMs: probe.readyAt - probe.startedAt,
    wallMs: bench.wallMs,
    throughputMBps:
      Object.values(bench.loaded).reduce((sum, { bytes }) => sum + bytes, 0) /
      MB /
      (bench.wallMs / 1000),
    longestFrameMs: probe.longestFrameMs,
    rssBeforeMB: before,
    rssPeakMB: peak,
    rssAfterMB: after,
  };
  return { loaded: bench.loaded, message, measures };
}

/** How long each change of a dashboard's filters takes. */
async function changeFilters(page, kind) {
  await page.click(`[data-testid="app-switcher-${kind}"]`);
  const times = () => page.evaluate(() => window.__BENCH__.reportMs);
  const before = (await times()).length;
  for (const [index, change] of FILTER_CHANGES[kind].entries()) {
    await change(page);
    await page.waitForFunction(
      (count) => window.__BENCH__.reportMs.length > count,
      before + index,
      60_000,
    );
  }
  return (await times()).slice(before);
}

async function run(app) {
  const opened = await app.open();
  try {
    const { loaded, message, measures } = await importFiles(opened);
    const reaggMs = {};
    for (const kind of Object.keys(loaded)) {
      reaggMs[kind] = await changeFilters(opened.page, kind);
    }
    const reaggAvgMs = average(Object.values(reaggMs).flat());
    return { loaded, message, measures: { ...measures, reaggMs, reaggAvgMs } };
  } finally {
    await opened.close();
  }
}

const average = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;

function summarize(rows) {
  const summary = {};
  for (const [name, first] of Object.entries(rows[0])) {
    if (typeof first !== "number") continue;
    const values = rows.map((row) => row[name]);
    summary[name] = { avg: average(values), min: Math.min(...values), max: Math.max(...values) };
  }
  return summary;
}

function print(target, summary) {
  const { uiReadyMs, wallMs, throughputMBps, rssPeakMB, reaggAvgMs, longestFrameMs } = summary;
  const line = (label, { avg, min, max }, unit) =>
    console.log(
      `  ${label.padEnd(16)}${avg.toFixed(0).padStart(6)} ${unit}  (${min.toFixed(0)}–${max.toFixed(0)})`,
    );
  console.log(`${target}, ${runs === 1 ? "1 run" : `average of ${runs} runs`}`);
  line("On the screen", uiReadyMs, "ms");
  line("Import", wallMs, "ms");
  line("Throughput", throughputMBps, "MB/s");
  line("Filter change", reaggAvgMs, "ms");
  line("Longest frame", longestFrameMs, "ms");
  line("Memory peak", rssPeakMB, "MB");
}

if (!options["skip-build"]) {
  execSync(targets.includes("native") ? "pnpm build:exe" : "pnpm build", { stdio: "inherit" });
}

/** The measures of each run, by target. */
const iterations = {};
/** What each run loaded, which should be the same. */
const loads = [];
for (const target of targets) {
  const app = target === "browser" ? await browserApp() : desktopApp(resolve(options.exe));
  iterations[target] = [];
  try {
    for (let number = 1; number <= runs; number++) {
      const { loaded, message, measures } = await run(app);
      loads.push(loaded);
      iterations[target].push(measures);
      console.log(`${target} ${number}/${runs}: ${measures.uiReadyMs.toFixed(0)} ms. ${message}`);
    }
  } finally {
    await app.close();
  }
}

if (new Set(loads.map((loaded) => JSON.stringify(loaded))).size > 1) {
  console.warn("Not all runs loaded the same:", ...loads);
}
const summary = Object.fromEntries(targets.map((it) => [it, summarize(iterations[it])]));
for (const target of targets) print(target, summary[target]);

if (!options["no-history"]) {
  const git = (command) => execSync(`git ${command}`, { encoding: "utf8" }).trim();
  const history = JSON.parse(readFileSync(HISTORY, "utf8"));
  const session = {
    at: new Date().toISOString(),
    note: options.note ?? null,
    git: {
      commit: git("rev-parse --short HEAD"),
      branch: git("rev-parse --abbrev-ref HEAD"),
      dirty: git("status --porcelain") !== "",
    },
    runs,
    inputs,
    inputBytes: inputs.reduce((sum, { bytes }) => sum + bytes, 0),
    loaded: loads[0],
    summary,
    iterations,
  };
  const rounded = (_key, value) =>
    typeof value === "number" ? Math.round(value * 10) / 10 : value;
  history.push(JSON.parse(JSON.stringify(session, rounded)));
  writeFileSync(HISTORY, `${JSON.stringify(history, null, 2)}\n`);
  console.log(`Added to ${HISTORY}`);
}
