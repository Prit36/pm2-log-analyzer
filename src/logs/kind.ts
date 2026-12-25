/**
 * Which kind of log a file is. The desktop app decides the same in `desktop/src/classifier.rs`;
 * `tests/unit/logKinds.json` holds both to one set of cases.
 */

export const LOG_KINDS = ["pm2", "mongo", "nginx"] as const;
export type LogKind = (typeof LOG_KINDS)[number];

/** How much of a file `logKind` looks at. */
export const HEAD_BYTES = 4096;

const fileName = (path: string) => path.toLowerCase().replace(/^.*[\\/]/s, "");

/** Whether a file cannot hold a log to show: hidden files, macOS metadata and error logs. */
export function isIgnoredFile(path: string): boolean {
  const name = fileName(path);
  return /^(?:\.|__macosx)/.test(name) || /^__macosx[\\/]/i.test(path) || name.includes("error");
}

export function logKindByName(path: string): LogKind | undefined {
  const name = fileName(path);
  if (/nginx|(?:^|[._-])access(?:[._-]|\d|$)/.test(name)) return "nginx";
  if (/mongod|(?:^|[._-])mongo(?:[._-]|\d|$)/.test(name)) return "mongo";
  if (/pm2|api[._-]out|out\.log|^api[.-]/.test(name)) return "pm2";
  return undefined;
}

function logKindByContent(head: Uint8Array): LogKind | undefined {
  const text = new TextDecoder().decode(head.subarray(0, HEAD_BYTES));
  // Before the methods of PM2 logs, which access logs also contain.
  if (/\[\d{2}\/[A-Za-z]{3}\/\d{4}:\d{2}:\d{2}:\d{2} [+-]\d{4}\] "/.test(text)) return "nginx";
  if (/"(?:\$date|msg|ctx)"|\[initandlisten\]|\[conn/.test(text)) return "mongo";
  if (/(?<![A-Z])(?:GET|POST|PUT|PATCH|HEAD|DELETE|OPTIONS) |\[cron\]|\[PM2\]/.test(text))
    return "pm2";
  return undefined;
}

/** The kind of a log from its name and first bytes. Access logs are certain by their content. */
export function logKind(path: string, head: Uint8Array): LogKind | undefined {
  const byContent = logKindByContent(head);
  return byContent === "nginx" ? byContent : (logKindByName(path) ?? byContent);
}
