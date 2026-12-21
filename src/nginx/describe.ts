/** How Nginx values read on screen, and what opening one of them means. */
import type { NginxSelection } from "../store/nginxStore";
import { formatMs } from "../utils/format";
import type { NginxCounts, NginxFocus, NginxFocusField } from "./types";
import { parseUserAgent, type ParsedAgent } from "./userAgent";

const STATUS_TEXT = new Map([
  [101, "Switching protocols"],
  [200, "OK"],
  [201, "Created"],
  [202, "Accepted"],
  [204, "No content"],
  [206, "Partial content"],
  [301, "Moved permanently"],
  [302, "Found"],
  [303, "See other"],
  [304, "Not modified"],
  [307, "Temporary redirect"],
  [308, "Permanent redirect"],
  [400, "Bad request"],
  [401, "Unauthorized"],
  [402, "Payment required"],
  [403, "Forbidden"],
  [404, "Not found"],
  [405, "Method not allowed"],
  [406, "Not acceptable"],
  [408, "Request timeout"],
  [409, "Conflict"],
  [410, "Gone"],
  [411, "Length required"],
  [412, "Precondition failed"],
  [413, "Payload too large"],
  [414, "URI too long"],
  [415, "Unsupported media type"],
  [416, "Range not satisfiable"],
  [422, "Unprocessable content"],
  [426, "Upgrade required"],
  [429, "Too many requests"],
  // Nginx's own codes.
  [444, "Closed without response"],
  [494, "Header too large"],
  [495, "SSL certificate error"],
  [496, "No SSL certificate"],
  [497, "HTTP sent to HTTPS port"],
  [499, "Client closed request"],
  [500, "Internal server error"],
  [501, "Not implemented"],
  [502, "Bad gateway"],
  [503, "Service unavailable"],
  [504, "Gateway timeout"],
]);

export function statusText(status: number): string {
  return STATUS_TEXT.get(status) ?? "";
}

export function formatLatency(ms: number | null): string {
  return ms == null ? "—" : formatMs(ms);
}

export const clientErrors = (row: NginxCounts) => row.errorCount - row.serverErrorCount;

export const noCounts = (): NginxCounts => ({
  count: 0,
  errorCount: 0,
  serverErrorCount: 0,
  bodyBytes: 0,
});

export function addCounts(total: NginxCounts, row: NginxCounts): void {
  total.count += row.count;
  total.errorCount += row.errorCount;
  total.serverErrorCount += row.serverErrorCount;
  total.bodyBytes += row.bodyBytes;
}

export type ReferrerParts = { host: string; path: string };

export function splitReferrer(value: string): ReferrerParts {
  if (value === "-" || value === "") return { host: "No referrer", path: "" };
  try {
    const url = new URL(value);
    return { host: url.host || url.protocol, path: `${url.pathname}${url.search}` };
  } catch {
    return { host: value, path: "" };
  }
}

/** "Chrome 155 · Windows". */
export function agentLabel(agent: ParsedAgent): string {
  if (!agent.os) return agent.name;
  return `${agent.name} · ${agent.os}${agent.mobile ? " mobile" : ""}`;
}

const VALUE_LABEL = {
  endpoint: (value) => value,
  client: (value) => (value === "-" ? "Not logged" : value),
  referrer: (value) => {
    const { host, path } = splitReferrer(value);
    return path === "/" ? host : `${host}${path}`;
  },
  site: (value) => (value === "-" ? "No referrer" : value),
  agent: (value) => agentLabel(parseUserAgent(value)),
} satisfies Record<NginxFocusField, (value: string) => string>;

export const valueLabel = (field: NginxFocusField, value: string) => VALUE_LABEL[field](value);

/** Opens the requests with one exact value. */
export function valueSelection(field: NginxFocusField, value: string): NginxSelection {
  return {
    kind: field,
    key: value,
    focus: { field, values: [value], label: valueLabel(field, value) },
  };
}

/**
 * Opens the requests of several values under one name, such as a country's addresses. `group`
 * says what they are grouped by, since a browser and a type can both be "Unknown".
 */
export function groupSelection(
  field: NginxFocusField,
  group: string,
  label: string,
  values: string[],
): NginxSelection {
  return { kind: field, key: `${group}: ${label}`, focus: { field, values, label } };
}

export const endpointKey = (row: { method: string; path: string }) => `${row.method} ${row.path}`;

/** Opens a status, within what is already in focus. */
export function statusSelection(status: number, focus?: NginxFocus): NginxSelection {
  const key = focus ? `${status} ${focus.label}` : String(status);
  return { kind: "status", key, status, ...(focus && { focus }) };
}

export const sameFocus = (a: NginxFocus, b: NginxFocus) =>
  a.field === b.field && a.values.join("\n") === b.values.join("\n");
