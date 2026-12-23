#!/usr/bin/env node
/**
 * Rebuild the Wasm cores in `src/wasm`, which workers load as separate Vite assets.
 * `node scripts/wasm-build.mjs zip rar` builds only those.
 * Requires: rustc/cargo (wasm32-unknown-unknown) and wasm-opt (Binaryen) on PATH — install
 * from https://github.com/WebAssembly/binaryen/releases
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

function run(cmd) {
  console.log(`$ ${cmd}`);
  execSync(cmd, { cwd: root, stdio: "inherit" });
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

const names = process.argv.slice(2);
for (const name of names.length > 0 ? names : ["pm2", "mongo", "nginx", "zip", "xlsx", "rar"]) {
  const crate = `wasm/${name}-core`;
  const output = `src/wasm/${name}_core.wasm`;
  console.log(`\n=== Building ${crate} ===`);
  run(`cargo build --manifest-path ${crate}/Cargo.toml --target wasm32-unknown-unknown --release`);
  const features = FEATURES.map((feature) => `--enable-${feature}`).join(" ");
  run(
    `wasm-opt -O3 ${features} --strip-producers --strip-target-features -o ${output} ` +
      `${crate}/target/wasm32-unknown-unknown/release/${name}_core.wasm`,
  );
  checkTypes(name, path.join(root, output));
  console.log(`${output}: ${fs.statSync(path.join(root, output)).size} bytes`);
}
