import xlsxCoreUrl from "./pkg_xlsx/xlsx_core_bg.wasm?url";

let cachedModule: Promise<WebAssembly.Module> | undefined;

/** Compiled once by the export worker. */
export function compileXlsxCoreModule(): Promise<WebAssembly.Module> {
  if (!cachedModule) cachedModule = WebAssembly.compileStreaming(fetch(xlsxCoreUrl));
  return cachedModule;
}
