import mongoCoreUrl from "./pkg_mongo/mongo_core_bg.wasm?url";

let cachedModule: Promise<WebAssembly.Module> | undefined;

/** Compile once; Module is structured-cloneable to Web Workers. */
export function compileMongoCoreModule(): Promise<WebAssembly.Module> {
  if (!cachedModule) cachedModule = WebAssembly.compileStreaming(fetch(mongoCoreUrl));
  return cachedModule;
}
