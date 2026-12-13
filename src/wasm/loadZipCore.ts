import zipCoreUrl from "./pkg_zip/zip_core_bg.wasm?url";

let cachedModule: Promise<WebAssembly.Module> | undefined;

/** Compile once; Module is structured-cloneable to Web Workers. */
export function compileZipCoreModule(): Promise<WebAssembly.Module> {
  if (!cachedModule) cachedModule = WebAssembly.compileStreaming(fetch(zipCoreUrl));
  return cachedModule;
}
