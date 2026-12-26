import { LATENCY_BIN_COUNT } from "../logs/latencyBins";
import { type EndpointDetail, type EndpointStatus, METHODS, type Pm2Result } from "../pm2/types";
import { Columns } from "../wasm/columns";
import type { Bytes } from "../wasm/core";

/** Numbers per endpoint: `NUMBERS` in `wasm/pm2-core/src/report/rows.rs`. */
const NUMBERS = 10;

/** Reads a report that `Reporter::report` in `wasm/pm2-core/src/report.rs` wrote. */
export function readPm2Report({ buffer }: Bytes): Pm2Result {
  const columns = new Columns(buffer);
  const head = columns.json<Omit<Pm2Result, "api">>();
  const numbers = columns.floats();
  const latencyBins = columns.integers();
  // Each path ends with a newline.
  const paths = columns.text().split("\n");
  paths.pop();
  const api = paths.map((path, row) => {
    const at = row * NUMBERS;
    const method = METHODS[numbers[at]!]!;
    return {
      key: `${method} ${path}`,
      method,
      path,
      count: numbers[at + 1]!,
      errorCount: numbers[at + 2]!,
      avgMs: numbers[at + 3]!,
      p50Ms: numbers[at + 4]!,
      p90Ms: numbers[at + 5]!,
      p95Ms: numbers[at + 6]!,
      p99Ms: numbers[at + 7]!,
      maxMs: numbers[at + 8]!,
      minMs: numbers[at + 9]!,
      latencyBins: latencyBins.subarray(row * LATENCY_BIN_COUNT, (row + 1) * LATENCY_BIN_COUNT),
    };
  });
  return { ...head, api };
}

/** Reads what `endpoint_detail` in `wasm/pm2-core/src/report/endpoint.rs` wrote. */
export function readEndpointDetail({ buffer }: Bytes): EndpointDetail {
  const columns = new Columns(buffer);
  const statuses = columns.json<EndpointStatus[]>();
  const paths = columns.text();
  return {
    statuses,
    paths: {
      path: paths === "" ? [] : paths.split("\n"),
      count: columns.integers(),
      clientErrors: columns.integers(),
      serverErrors: columns.integers(),
      firstSeen: columns.integers(),
      lastSeen: columns.integers(),
      avgMs: columns.floats(),
      minMs: columns.floats(),
      maxMs: columns.floats(),
    },
  };
}
