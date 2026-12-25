import type { LogKind } from "../logs/kind";
import { mongoResult } from "../mongo/types";
import type { Bytes } from "../wasm/core";
import type { Reports } from "./engine";
import { readPm2Report } from "./pm2Report";

const json = (bytes: Bytes) => JSON.parse(new TextDecoder().decode(bytes));

const READERS: { [Kind in LogKind]: (bytes: Bytes) => Reports[Kind] } = {
  pm2: readPm2Report,
  mongo: (bytes) => mongoResult(json(bytes)),
  nginx: json,
};

/** Reads a report that the Rust core of its kind wrote. */
export function readReport<Kind extends LogKind>(kind: Kind, bytes: Bytes): Reports[Kind] {
  return READERS[kind](bytes);
}
