import nginxCoreUrl from "./pkg_nginx/nginx_core_bg.wasm?url";

let cachedModule: Promise<WebAssembly.Module> | undefined;

/** Compile once; Module is structured-cloneable to Web Workers. */
export function compileNginxCoreModule(): Promise<WebAssembly.Module> {
  if (!cachedModule) cachedModule = WebAssembly.compileStreaming(fetch(nginxCoreUrl));
  return cachedModule;
}
