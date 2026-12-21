import { formatNum } from "../utils/format";

/** Command fields that only matter to the driver. */
const PLUMBING = new Set(["lsid", "$clusterTime", "$db", "$readPreference", "txnNumber"]);
const LINE_WIDTH = 64;
/** Longer lists show this many values and a count of the rest. */
const LIST_LIMIT = 8;

type Doc = { [key: string]: unknown };

function isDoc(value: unknown): value is Doc {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extended JSON scalars as the shell writes them. */
function scalar(value: unknown): string | null {
  if (!isDoc(value)) return Array.isArray(value) ? null : JSON.stringify(value);
  const keys = Object.keys(value);
  if (keys.length !== 1) return null;
  const inner = value[keys[0]!];
  if (keys[0] === "$oid") return `ObjectId(${JSON.stringify(inner)})`;
  if (keys[0] === "$date") return `ISODate(${JSON.stringify(inner)})`;
  if (keys[0] === "$numberDecimal" || keys[0] === "$numberLong") return String(inner);
  return null;
}

/**
 * `value` the way the MongoDB shell prints it, on one line where it fits. `limit` cuts long lists
 * of values short.
 */
function print(value: unknown, indent: number, prefix: number, limit: number): string {
  const plain = scalar(value);
  if (plain !== null) return plain;
  const list = Array.isArray(value);
  // SAFETY: what is neither a scalar nor an array is an object.
  const entries = list ? value.map((item) => ["", item] as const) : Object.entries(value as Doc);
  const [open, close] = list ? ["[", "]"] : ["{", "}"];
  if (entries.length === 0) return open + close;
  const nameOf = (key: string) =>
    list ? "" : `${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}: `;
  const cut = list && entries.length > limit + 1 ? entries.slice(0, limit) : entries;
  const parts = cut.map(([key, item]) => {
    const name = nameOf(key);
    return name + print(item, indent + 2, name.length, limit);
  });
  if (cut !== entries) parts.push(`/* ${formatNum(entries.length - cut.length)} more */`);
  const inline = list ? `[${parts.join(", ")}]` : `{ ${parts.join(", ")} }`;
  if (!inline.includes("\n") && indent + prefix + inline.length <= LINE_WIDTH) return inline;
  if (entries.length === 1) {
    // A lone member opens on its parent's line, so nested conditions do not drift to the right.
    const [key, item] = entries[0]!;
    const gap = list ? "" : " ";
    const name = open + gap + nameOf(key);
    return name + print(item, indent, prefix + name.length, limit) + gap + close;
  }
  const pad = " ".repeat(indent + 2);
  return `${open}\n${parts.map((part) => pad + part).join(",\n")}\n${" ".repeat(indent)}${close}`;
}

export type LoggedCommand = {
  command: string;
  /** With long lists of values cut short. */
  short: string;
  /** Name of the error that ended the query. */
  error: string;
  appName: string;
};

/** The command of a slow query line, or null when the line is not valid JSON. */
export function readCommand(line: string): LoggedCommand | null {
  let attr: Doc;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isDoc(parsed) || !isDoc(parsed.attr)) return null;
    attr = parsed.attr;
  } catch {
    return null;
  }
  // A getMore only names its cursor; the query that opened it says what it reads.
  const source = isDoc(attr.originatingCommand) ? attr.originatingCommand : attr.command;
  if (!isDoc(source)) return null;
  const shown = Object.fromEntries(Object.entries(source).filter(([key]) => !PLUMBING.has(key)));
  return {
    command: print(shown, 0, 0, Infinity),
    short: print(shown, 0, 0, LIST_LIMIT),
    error: [attr.errName, attr.errMsg].filter((part) => typeof part === "string").join(": "),
    appName: typeof attr.appName === "string" ? attr.appName : "",
  };
}

/** Any log line as indented JSON, or as it is when it does not parse. */
export function prettyLine(line: string): string {
  try {
    return print(JSON.parse(line), 0, 0, Infinity);
  } catch {
    return line;
  }
}
