/** What both contract tests share: their options, the comparison and the files it needs. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { differences, digest } from "./digest.mjs";
import { writeFixtures } from "./fixtures.mjs";

const { values, positionals: files } = parseArgs({
  allowPositionals: true,
  options: { update: { type: "boolean" }, dump: { type: "string" } },
});
const fixtures = files.length === 0 ? writeFixtures() : null;
process.once("exit", () => fixtures && rmSync(fixtures, { recursive: true, force: true }));

export function options() {
  return {
    files,
    /** The path of a fixture, or of a file from the command line. */
    folder: (file) => (fixtures ? join(fixtures, file) : resolve(file)),
    /** The imports to run: `known` ones, or one for each file from the command line. */
    steps: (known) =>
      files.length === 0
        ? known
        : Object.fromEntries(files.map((file) => [basename(file), [{ files: [file] }]])),
  };
}

/** Dumps the reports, then compares them with the ones in the repository. */
export function finish(target, reports, problems = []) {
  // The fixture folder has another name in each run.
  const text = JSON.stringify(reports);
  if (values.dump) {
    mkdirSync(values.dump, { recursive: true });
    for (const [name, report] of Object.entries(reports)) {
      const file = join(values.dump, `${target} ${name.replace(/[^\w.-]+/g, " ")}.json`);
      writeFileSync(file, JSON.stringify(report, null, 1));
    }
  }
  const actual = Object.fromEntries(
    Object.entries(JSON.parse(text)).map(([name, report]) => [name, digest(report)]),
  );
  if (values.dump) {
    writeFileSync(join(values.dump, `${target}.json`), JSON.stringify(actual, null, 2));
  }
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
  if (files.length > 0) return;

  const path = new URL(`golden/${target}.json`, import.meta.url);
  if (values.update) {
    mkdirSync(new URL(".", path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(actual, null, 2)}\n`);
    return;
  }
  const changed = differences(JSON.parse(readFileSync(path, "utf8")), actual);
  if (changed.length === 0) {
    console.log(`${target}: ${Object.keys(actual).length} imports give the same reports`);
    return;
  }
  console.error(changed.join("\n"));
  console.error(`${changed.length} differences; run with --update if they are intended`);
  process.exitCode = 1;
}
