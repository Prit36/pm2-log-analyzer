/**
 * One browser run against the real Vite app (Web Worker + React + Zustand).
 * Usage: node scripts/bench/runBrowserOnce.mjs <baseUrl> <logfile>
 * Progress logs → stderr; result JSON → stdout.
 */
import { statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { launch, processTreeMB } from "./browser.mjs";

const baseUrl = process.argv[2] ?? "http://127.0.0.1:4173";
const filePath = resolve(process.argv[3] ?? "test_data/api-out-5gb.log");
const fileBytes = statSync(filePath).size;

function log(...args) {
  console.error("[bench]", ...args);
}

log("launch chromium");
const { page, pid, close } = await launch();
page.timeout = 120_000;

page.onError((message) => log("pageerror", message));
page.onConsole((type, text) => {
  if (type === "error") log("console.error", text);
});

async function chromeMetrics() {
  const map = await page.metrics();
  // Heap sizes in bytes: these cover main isolate; worker is separate.
  const used = map.JSHeapUsedSize ?? null;
  const total = map.JSHeapTotalSize ?? null;
  return {
    jsHeapUsedMB: used != null ? used / (1024 * 1024) : null,
    jsHeapTotalMB: total != null ? total / (1024 * 1024) : null,
    taskDuration: map.TaskDuration ?? null,
    scriptDuration: map.ScriptDuration ?? null,
    layoutCount: map.LayoutCount ?? null,
  };
}

const memSamples = [];
async function sample(label) {
  const chrome = await chromeMetrics();
  const rss = await processTreeMB(pid);
  memSamples.push({
    label,
    t: performance.now(),
    browserRssMB: rss,
    jsHeapUsedMB: chrome.jsHeapUsedMB,
    jsHeapTotalMB: chrome.jsHeapTotalMB,
  });
  log(
    `mem[${label}] RSS=${rss != null ? rss.toFixed(0) + "MB" : "?"}  heap=${chrome.jsHeapUsedMB != null ? chrome.jsHeapUsedMB.toFixed(1) + "MB" : "?"}`,
  );
  return chrome;
}

try {
  log("goto", baseUrl);
  await page.goto(baseUrl);

  log("wait file input");
  await page.waitForSelector('[data-testid="log-file-input"]', {
    attached: true,
    timeout: 15_000,
  });

  await page.evaluate(() => {
    delete window.__PM2_BENCH__;
  });

  await sample("before");
  const wall0 = performance.now();

  log("setInputFiles", basename(filePath), `${(fileBytes / 1024 / 1024).toFixed(1)} MB`);
  await page.setInputFiles('[data-testid="log-file-input"]', filePath);

  // Sample while parsing (worker holds most memory here)
  const parsePoll = setInterval(() => {
    void sample("parsing");
  }, 1500);

  log("wait parse complete (__PM2_BENCH__)");
  await page.waitForFunction(
    () =>
      Number.isFinite(window.__PM2_BENCH__?.parseWallMs) &&
      (window.__PM2_BENCH__?.parseWallMs ?? 0) > 0,
    undefined,
    10 * 60 * 1000,
  );
  clearInterval(parsePoll);

  log("wait KPI row");
  await page.waitForSelector('[data-testid="kpi-row"]', { timeout: 30_000 });
  const uploadToReadyMs = performance.now() - wall0;
  log(`parse done in ${(uploadToReadyMs / 1000).toFixed(2)}s (upload→KPI)`);
  await sample("after-parse");

  await page.evaluate(() => {
    if (window.__PM2_BENCH__) {
      window.__PM2_BENCH__.reaggTimes = [];
      window.__PM2_BENCH__.reaggStages = [];
    }
  });

  async function waitReaggCount(n) {
    await page.waitForFunction(
      (need) => (window.__PM2_BENCH__?.reaggTimes?.length ?? 0) >= need,
      n,
      180_000,
    );
  }

  log("reagg #1 status=2xx");
  await page.fill('[data-testid="filter-status"]', "2xx");
  await waitReaggCount(1);
  await sample("reagg-1");

  log("reagg #2 status=all");
  await page.fill('[data-testid="filter-status"]', "all");
  await waitReaggCount(2);
  await sample("reagg-2");

  log("reagg #3 minMs=50");
  await page.fill('[data-testid="filter-min-ms"]', "50");
  await waitReaggCount(3);
  await sample("reagg-3");

  const finalBench = await page.evaluate(() => window.__PM2_BENCH__);
  const reaggTimes = finalBench?.reaggTimes ?? [];
  const metricsAfter = await chromeMetrics();
  const workerWasmHeapMB = finalBench?.workerWasmHeapMB ?? null;

  const rssVals = memSamples.map((s) => s.browserRssMB).filter((n) => Number.isFinite(n) && n > 0);
  const heapVals = memSamples.map((s) => s.jsHeapUsedMB).filter(Number.isFinite);

  log("done");
  await close();

  const out = {
    method: "browser-app",
    baseUrl,
    filePath,
    fileBytes,
    fileMB: fileBytes / (1024 * 1024),
    fileName: basename(filePath),
    parse: {
      wallMs: finalBench.parseWallMs,
      wallSec: finalBench.parseWallMs / 1000,
      uploadToReadyMs,
      uploadToReadySec: uploadToReadyMs / 1000,
      throughputMBps: fileBytes / (1024 * 1024) / (finalBench.parseWallMs / 1000),
    },
    stages: finalBench.stages ?? null,
    reaggregate: {
      runs: reaggTimes.length,
      wallMs: reaggTimes,
      avgWallMs: reaggTimes.length
        ? reaggTimes.reduce((a, b) => a + b, 0) / reaggTimes.length
        : null,
      stages: finalBench.reaggStages ?? [],
    },
    memory: {
      browserRssBeforeMB: memSamples.find((s) => s.label === "before")?.browserRssMB ?? null,
      browserRssAfterMB: memSamples.at(-1)?.browserRssMB ?? null,
      browserRssPeakMB: rssVals.length ? Math.max(...rssVals) : null,
      workerWasmHeapMB,
      jsHeapUsedBeforeMB: memSamples.find((s) => s.label === "before")?.jsHeapUsedMB ?? null,
      jsHeapUsedAfterMB: metricsAfter.jsHeapUsedMB,
      jsHeapPeakMB: heapVals.length ? Math.max(...heapVals) : null,
      jsHeapTotalAfterMB: metricsAfter.jsHeapTotalMB,
      samples: memSamples.length,
      note: "browserRssPeakMB = sum of the WorkingSets of all browser processes (includes workers). jsHeap* = main-world isolate only.",
    },
    chrome: {
      taskDuration: metricsAfter.taskDuration,
      scriptDuration: metricsAfter.scriptDuration,
      layoutCount: metricsAfter.layoutCount,
    },
    result: {
      matched: finalBench.matched,
      unmatched: finalBench.unmatched,
      apiEndpoints: finalBench.apiEndpoints,
      cronJobs: finalBench.cronJobs,
      p95Ms: finalBench.p95Ms,
    },
  };

  process.stdout.write(JSON.stringify(out) + "\n");
} catch (err) {
  log("FAILED", err);
  try {
    await close();
  } catch {
    /* ignore */
  }
  process.exit(1);
}
