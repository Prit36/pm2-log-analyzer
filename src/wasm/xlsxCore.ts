import { Core, type WasmCore, type WasmObject } from "./core";
import url from "./xlsx_core.wasm?url";

export type XlsxWriter = WasmObject & {
  /** Where to write up to `length` bytes for `write` or `write_rows`. */
  input_ptr(length: number): number;
  write(length: number): void;
  begin_rows(firstRow: number, hasHeight: boolean): void;
  number_column(style: number): void;
  text_column(style: number): void;
  choice_column(): void;
  add_choice(column: number, text: string, style: number): void;
  write_rows(count: number, textLength: number): void;
  end_entry(): void;

  out_ptr(): number;
  out_len(): number;
  clear_out(): void;
  crc(): number;
  size(): number;
};

export type XlsxCore = WasmCore & { XlsxWriter: new () => XlsxWriter };

export const xlsxCore = new Core<XlsxCore>(url);
