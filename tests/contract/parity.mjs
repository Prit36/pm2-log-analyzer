/**
 * Compares what the browser and the desktop app report about the same logs, from the dumps of the
 * other two tests:
 *
 * node tests/contract/parity.mjs <folder with both dumps>
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Differences that are there on purpose or wait for a decision, see `docs/architecture`. */
const KNOWN = [
  {
    why: "tasks.md: only the browser keeps the first part of a damaged PM2 log",
    is: ({ title }) => title === "zip with only a damaged log",
  },
  {
    why: "ADR 2: only the browser takes unrecognized files in archives for PM2 logs",
    is: ({ path }) => /^pm2 (> .*)?(unmatched|unmatchedCount|fileNames?|fileSize)$/.test(path),
  },
];

const folder = process.argv[2];
const read = (target, name) =>
  JSON.parse(readFileSync(join(folder, `${target} ${name}.json`), "utf8"));

/** The desktop rounds to two decimals. */
const isClose = (a, b) =>
  a === b ||
  (typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= 0.0051 + a * 1e-5);

/** Typed arrays are dumped as objects. */
function plain(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const keys = Object.keys(value);
  const isList = keys.length > 0 && keys.every((key, index) => key === String(index));
  return isList ? Object.values(value) : value;
}

function* compare(browser, desktop, path) {
  const [a, b] = [plain(browser), plain(desktop)];
  if (isClose(a, b)) return;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") {
    yield { path, a, b };
    return;
  }
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    yield* compare(a[key], b[key], Array.isArray(a) ? path : `${path} > ${key}`);
  }
}

/** The parts both have: rows in one order, and without what the page works out itself. */
function comparable(mode, report) {
  if (mode === "pm2") {
    const sorted = (rows, name) => rows.toSorted((a, b) => (name(a) < name(b) ? -1 : 1));
    const api = report.api.map(({ key: _key, latencyBins: _bins, ...row }) => row);
    return {
      ...report,
      api: sorted(api, ({ method, path }) => `${method} ${path}`),
      cron: sorted(report.cron, ({ name }) => name),
    };
  }
  return report;
}

let compared = 0;
const problems = new Map();
function check(title, mode, browser, desktop) {
  compared++;
  for (const found of compare(browser, desktop, mode)) {
    if (KNOWN.some(({ is }) => is({ title, ...found }))) continue;
    const values = `${JSON.stringify(found.a)} and ${JSON.stringify(found.b)}`.slice(0, 200);
    problems.set(`${title}: ${found.path}`, values);
  }
}

const names = readdirSync(folder).flatMap((file) => /^desktop (.+)\.json$/.exec(file)?.[1] ?? []);
for (const name of names) {
  const [browser, desktop] = [read("browser", name), read("desktop", name)];
  for (const mode of ["pm2", "mongo", "nginx"]) {
    // The targets word their errors differently.
    const { views = {}, error: _, ...shown } = desktop[mode];
    const { views: browserViews, error: _error, ...browserShown } = browser[mode];
    for (const state of [shown, browserShown]) state.report &&= comparable(mode, state.report);
    check(name, mode, browserShown, shown);
    for (const [view, filtered] of Object.entries(views)) {
      const reports = [browserViews[view], filtered].map((report) => comparable(mode, report));
      check(`${name}, ${view}`, mode, ...reports);
    }
  }
  if (desktop.details) check(name, "details", browser.details, desktop.details);
}
for (const [where, values] of problems) console.error(`${where}: ${values}`);
console.log(
  `${compared} reports compared, ${problems.size} differences between browser and desktop`,
);
if (problems.size > 0 || compared === 0) process.exitCode = 1;
