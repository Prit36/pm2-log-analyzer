import { XLSX_CORE_WASM_BASE64 } from "./xlsxCoreBytes";

export function xlsxCoreWasmBytes(): Uint8Array {
  const bin = atob(XLSX_CORE_WASM_BASE64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
