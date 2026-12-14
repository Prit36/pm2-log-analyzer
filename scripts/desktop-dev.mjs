/**
 * Desktop development: Vite dev server plus a debug build of the desktop app,
 * rebuilt and restarted whenever its Rust sources change. Closing the window stops both.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { watch } from "node:fs";
import { createServer } from "vite";

const server = await createServer();
await server.listen();
server.printUrls();

let app = null;
let building = false;
let stale = false;

async function rebuild() {
  if (building) {
    stale = true;
    return;
  }
  building = true;
  do {
    stale = false;
    // Windows cannot overwrite a running executable.
    if (app) {
      const closing = app;
      app = null;
      closing.kill();
      if (closing.exitCode === null && closing.signalCode === null) await once(closing, "exit");
    }
    const build = spawn("cargo", ["build", "--manifest-path", "desktop/Cargo.toml"], {
      stdio: "inherit",
    });
    const [code] = await once(build, "exit");
    if (code !== 0 || stale) continue;
    const started = spawn("desktop/target/debug/app.exe", { stdio: "inherit" });
    app = started;
    started.on("exit", (exitCode) => {
      if (app === started) process.exit(exitCode ?? 0);
    });
  } while (stale);
  building = false;
}

let timer;
for (const dir of [
  "desktop/src",
  "wasm/pm2-core/src",
  "wasm/mongo-core/src",
  "wasm/nginx-core/src",
  "wasm/simd-core/src",
  "wasm/inflate-core/src",
]) {
  watch(dir, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(rebuild, 200);
  });
}
await rebuild();
