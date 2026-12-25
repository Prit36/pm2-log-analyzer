/**
 * Runs the imports of `browser.mjs` in the desktop app's Rust code, without its window, and
 * compares the reports with `golden/native.json`. Takes the same options.
 */
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { finish, options } from "./golden.mjs";
import { IMPORTS, VIEWED, VIEWS } from "./scenarios.mjs";

const { files, folder, steps } = options();
const cargo = ["--release", "--manifest-path", "desktop/Cargo.toml", "--example", "import_report"];
const built = execFileSync("cargo", ["build", ...cargo, "--message-format=json"], {
  encoding: "utf8",
  maxBuffer: 1 << 28,
  stdio: ["ignore", "pipe", "inherit"],
});
const { executable } = built
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line))
  .findLast((message) => message.executable);

const { DEFAULT_MONGO_FILTERS } = await import("../../src/mongo/types.ts");
const { DEFAULT_NGINX_FILTERS } = await import("../../src/nginx/types.ts");
const PM2_FILTERS = {
  normalizeMode: "collapseIds",
  statusFamily: "all",
  minMs: 0,
  cronQuery: "",
  cronMinMs: 0,
  cronShowFailedOnly: false,
  dateFilter: null,
};

/** The app's import code in a process of its own, so nothing is loaded yet. */
function start() {
  const child = spawn(executable, { stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface(child.stdout)[Symbol.asyncIterator]();
  return {
    async run(request) {
      child.stdin.write(`${JSON.stringify(request)}\n`);
      const { value, done } = await lines.next();
      if (done) throw new Error(`The import ended with code ${child.exitCode}`);
      return JSON.parse(value);
    },
    stop: () => child.stdin.end(),
  };
}

async function load(app, { files: names, append }, filters = {}) {
  const result = await app.run({
    paths: names.map((name) => folder(name)),
    uploadMode: append ? "append" : "replace",
    pm2Options: { ...PM2_FILTERS, ...filters.pm2 },
    mongoOptions: { ...DEFAULT_MONGO_FILTERS, ...filters.mongo },
    nginxOptions: { ...DEFAULT_NGINX_FILTERS, ...filters.nginx },
  });
  if (result.error !== undefined) return { error: result.error.replaceAll(folder(""), "") };
  const report = {
    files: result.files.map(({ path: _path, ...file }) => file),
    unread: result.unread,
  };
  for (const mode of ["pm2", "mongo", "nginx"]) {
    const url = result[mode]?.payload?.url;
    report[mode] = url ? await (await fetch(url)).json() : null;
  }
  return report;
}

const reports = {};
for (const [name, parts] of Object.entries(steps(IMPORTS))) {
  console.error(name);
  const app = start();
  for (const part of parts) reports[name] = await load(app, part);
  if (name === VIEWED && files.length === 0) {
    for (const [mode, views] of Object.entries(VIEWS)) {
      const seen = {};
      for (const [view, filters] of Object.entries(views)) {
        seen[view] = (await load(app, parts[0], { [mode]: filters }))[mode];
      }
      reports[name][mode].views = seen;
    }
  }
  app.stop();
}
finish("native", reports);
