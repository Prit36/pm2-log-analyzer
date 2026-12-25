#!/usr/bin/env node
/**
 * Rebuild the Wasm cores in `src/wasm`, which workers load as separate Vite assets.
 * `node scripts/wasm-build.mjs zip rar` builds only those. `--check` builds nothing into `src`,
 * but fails if a file there is not what its source builds to with the same tools.
 * Requires: rustc/cargo (wasm32-unknown-unknown) and wasm-opt (Binaryen) on PATH — install
 * from https://github.com/WebAssembly/binaryen/releases
 */
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { check: { type: "boolean" } },
});
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILT = "desktop/target/wasm32-unknown-unknown/wasm";
const CORES = ["pm2", "mongo", "nginx", "zip", "xlsx", "rar"];

const FEATURES = [
  "simd",
  "relaxed-simd",
  "tail-call",
  "extended-const",
  "bulk-memory",
  "mutable-globals",
  "sign-ext",
  "nontrapping-float-to-int",
];

function run(program, args, env = {}) {
  console.log(`$ ${program} ${args.join(" ")}`);
  execFileSync(program, args, {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
}

/** Panics name their source files. Without the folders of this computer, builds are the same. */
function withoutLocalPaths() {
  const rustc = (...args) => execFileSync("rustc", args, { encoding: "utf8" }).trim();
  const commit = /^commit-hash: (.+)$/m.exec(rustc("-vV"))[1];
  // rustc joins the last folders with slashes on every system.
  const library = `${rustc("--print", "sysroot")}${path.sep}lib/rustlib/src/rust`;
  const folders = [
    [root, "."],
    [library, `/rustc/${commit}`],
  ];
  const flags = folders.map(([from, to]) => JSON.stringify(`--remap-path-prefix=${from}=${to}`));
  return `target.wasm32-unknown-unknown.rustflags=[${flags.join(",")}]`;
}

function requireWasmOpt() {
  try {
    const v = execSync("wasm-opt --version", { encoding: "utf8" }).trim();
    console.log(`wasm-opt: ${v}`);
  } catch {
    console.error(
      "wasm-opt not found. Install Binaryen and put wasm-opt on PATH:\n" +
        "  https://github.com/WebAssembly/binaryen/releases\n" +
        "  (Windows: extract bin/wasm-opt.exe into a directory on PATH)",
    );
    process.exit(1);
  }
}

/** Nothing else compares the types in `src/wasm/*Core.ts` with what the Rust code exports. */
function checkTypes(name, wasm) {
  const exported = WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(wasm)))
    .map((item) => item.name.split(".").at(-1))
    .filter((item) => !["memory", "alloc", "new", "free"].includes(item));
  const source = fs.readFileSync(path.join(root, `src/wasm/${name}Core.ts`), "utf8");
  const declared = [...source.matchAll(/^ {2}(\w+)\(/gm)].map((match) => match[1]);
  const missing = exported.filter((item) => !declared.includes(item));
  const extra = declared.filter((item) => !exported.includes(item));
  if (missing.length + extra.length === 0) return;
  console.error(`src/wasm/${name}Core.ts lacks [${missing}] and declares unknown [${extra}]`);
  process.exit(1);
}

requireWasmOpt();

const config = withoutLocalPaths();
for (const name of positionals.length > 0 ? positionals : CORES) {
  const committed = `src/wasm/${name}_core.wasm`;
  const output = values.check ? `${BUILT}/${name}_core.opt.wasm` : committed;
  console.log(`\n=== Building wasm/${name}-core ===`);
  // One crate at a time: together, they would share the features that any of them turns on.
  const target = ["--target", "wasm32-unknown-unknown", "--profile", "wasm"];
  run("cargo", ["build", "--locked", "-p", `${name}-core`, ...target, "--config", config]);
  const features = FEATURES.map((feature) => `--enable-${feature}`);
  const strip = ["--strip-producers", "--strip-target-features"];
  run("wasm-opt", ["-O3", ...features, ...strip, "-o", output, `${BUILT}/${name}_core.wasm`]);
  checkTypes(name, path.join(root, output));
  const bytes = fs.readFileSync(path.join(root, output));
  console.log(`${output}: ${bytes.length} bytes`);
  if (values.check && !bytes.equals(fs.readFileSync(path.join(root, committed)))) {
    console.error(`${committed} is not what wasm/${name}-core builds to. Run pnpm wasm:build.`);
    process.exitCode = 1;
  }
}
