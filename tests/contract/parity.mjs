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
    why: "tasks.md: only the browser keeps the logs before the damage in an archive",
    is: ({ title, path }) => title === "good copies beside a cut tar" && path.startsWith("pm2"),
  },
  {
    why: "ADR 2: only the browser takes unrecognized files in archives for PM2 logs",
    is: ({ path }) => /^pm2 (> .*)?(unmatched|unmatchedCount|fileNames|fileSize)$/.test(path),
  },
];

const folder = process.argv[2];
const read = (target, name) =>
  JSON.parse(readFileSync(join(folder, `${target} ${name}.json`), "utf8"));

/** Typed arrays are dumped as objects. */
function plain(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const keys = Object.keys(value);
  const isList = keys.length > 0 && keys.every((key, index) => key === String(index));
  return isList ? Object.values(value) : value;
}

function* compare(browser, desktop, path) {
  const [a, b] = [plain(browser), plain(desktop)];
  if (a === b) return;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") {
    yield { path, a, b };
    return;
  }
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    yield* compare(a[key], b[key], Array.isArray(a) ? path : `${path} > ${key}`);
  }
}

/** The rows in one order: the page sorts them, and threads find them in another one each time. */
function sorted(mode, report) {
  if (mode !== "pm2" || !report) return report;
  const by = (rows, name) => rows.toSorted((a, b) => (name(a) < name(b) ? -1 : 1));
  return { ...report, api: by(report.api, (it) => it.key), cron: by(report.cron, (it) => it.name) };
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
    const { views = {}, ...shown } = desktop[mode];
    const { views: browserViews, ...browserShown } = browser[mode];
    for (const state of [shown, browserShown]) state.report = sorted(mode, state.report);
    check(name, mode, browserShown, shown);
    for (const [view, filtered] of Object.entries(views)) {
      check(`${name}, ${view}`, mode, sorted(mode, browserViews[view]), sorted(mode, filtered));
    }
  }
  check(name, "messages", browser.messages, desktop.messages);
  if (desktop.details) check(name, "details", browser.details, desktop.details);
}
for (const [where, values] of problems) console.error(`${where}: ${values}`);
console.log(
  `${compared} reports compared, ${problems.size} differences between browser and desktop`,
);
if (problems.size > 0 || compared === 0) process.exitCode = 1;
