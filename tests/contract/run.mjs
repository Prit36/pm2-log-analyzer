/**
 * Runs all contract tests: `pnpm test:contract`, or with `--update` after an intended change of
 * the reports.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = mkdtempSync(join(tmpdir(), "log-reports-"));
const run = (test, ...args) =>
  spawnSync(process.execPath, [`tests/contract/${test}.mjs`, ...args], { stdio: "inherit" })
    .status === 0;

const options = ["--dump", folder, ...process.argv.slice(2)];
// Each runs even if another failed, to tell whether one target or both changed.
const passed = [run("reports", "browser", ...options)];
// The desktop app is a Windows program.
if (process.platform === "win32") {
  passed.push(run("reports", "desktop", ...options), run("parity", folder));
}
rmSync(folder, { recursive: true, force: true });
process.exitCode = passed.every(Boolean) ? 0 : 1;
