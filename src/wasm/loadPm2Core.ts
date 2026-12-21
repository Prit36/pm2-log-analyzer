import pm2CoreUrl from "./pkg/pm2_core_bg.wasm?url";

let cachedModule: Promise<WebAssembly.Module> | undefined;

/** Compile once on the coordinator; Module is structured-cloneable to workers. */
export function compilePm2CoreModule(): Promise<WebAssembly.Module> {
  if (!cachedModule) cachedModule = WebAssembly.compileStreaming(fetch(pm2CoreUrl));
  return cachedModule;
}
