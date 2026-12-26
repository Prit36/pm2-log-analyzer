/**
 * Runs all contract tests: `pnpm test:contract`, or with `--update` after an intended change of
 * the reports.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const folder = mkdtempSync(join(tmpdir(), "log-reports-"));
const run = (test, ...args) =>
  spawnSync(process.execPath, [`tests/contract/${test}.mjs`, ...args], { stdio: "inherit" })
    .status === 0;

const { values } = parseArgs({ options: { update: { type: "boolean" } } });
const options = ["--dump", folder];
if (values.update) options.push("--record");
// Each runs even if another failed, to tell whether one target or both changed.
const passed = [run("reports", "browser", ...options)];
// The desktop app is a Windows program.
if (process.platform === "win32") {
  passed.push(run("reports", "desktop", ...options), run("parity", folder));
}
// Publish one baseline only after every available target has succeeded and agreed.
if (values.update && passed.every(Boolean)) {
  copyFileSync(join(folder, "browser.json"), new URL("golden.json", import.meta.url));
}
rmSync(folder, { recursive: true, force: true });
process.exitCode = passed.every(Boolean) ? 0 : 1;
