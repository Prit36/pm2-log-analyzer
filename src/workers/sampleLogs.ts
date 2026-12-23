import type { AppMode } from "../store/appModeStore";

/** About 1 MB of each log. */
const LINES = { pm2: 12_000, mongo: 2000, nginx: 5000 } satisfies Record<AppMode, number>;
/** The logs start here and cover three days, so the reports have several days to draw. */
const START = Date.UTC(2026, 0, 5);
const DURATION_MS = 3 * 86_400_000;

/** Numbers below `limit` that look random and are the same each time. */
type Random = (limit: number) => number;

const pick = <T>(random: Random, values: readonly T[]): T => values[random(values.length)]!;
const two = (value: number) => String(value).padStart(2, "0");
const clock = (at: Date) =>
  `${two(at.getUTCHours())}:${two(at.getUTCMinutes())}:${two(at.getUTCSeconds())}`;
const id = (random: Random) => (random(2 ** 30) + 2 ** 30).toString(16).repeat(3);

const NAMES = ["orders", "users", "invoices", "sessions", "products", "reports"];
const JOBS = ["cleanup", "send-mail", "sync-stock"];
const STATUSES = [200, 200, 200, 200, 201, 304, 400, 404, 500];

const LINE_OF = {
  pm2(at, random) {
    const stamp = `${at.toISOString().slice(0, 19)}: `;
    const kind = random(16);
    if (kind === 0) {
      const job = pick(random, JOBS);
      return `${stamp}[cron] start ${job}\n${stamp}[cron] done ${job} ${random(4000)}ms`;
    }
    if (kind < 3) return `${stamp}New Connection { address: '::ffff:192.0.2.${random(250)}' }`;
    if (kind < 5) return `${stamp}Stock of ${pick(random, NAMES)} is ${random(500)}`;
    if (kind === 5) return `{\n  name: '${pick(random, NAMES)}',\n  size: ${random(900)}\n}`;
    const path = `/api/${pick(random, NAMES)}/${pick(random, ["", "list", random(9999), id(random)])}`;
    const query = random(3) === 0 ? `?page=${random(40)}&limit=20` : "";
    const method = pick(random, ["GET", "GET", "GET", "POST", "PUT", "OPTIONS"]);
    const status = pick(random, STATUSES);
    const color = status >= 500 ? 31 : status >= 400 ? 33 : status >= 300 ? 36 : 32;
    const ms = `${random(1200)}.${two(random(100))}${random(10)}`;
    return `${stamp}\x1b[0m${method} ${path}${query} \x1b[${color}m${status}\x1b[0m ${ms} ms - ${random(9000)}\x1b[0m`;
  },

  mongo(at, random) {
    const head = (component: string, code: number, message: string) =>
      `{"t":{"$date":"${at.toISOString().slice(0, -1)}+00:00"},"s":"I",  "c":"${component}", ` +
      `"id":${code},   "ctx":"conn${random(64)}","msg":"${message}","attr":{`;
    const kind = random(16);
    const remote = `"remote":"192.0.2.${random(6)}:${40000 + random(9999)}"`;
    if (kind === 0) {
      return `${head("NETWORK", 22943, "Connection accepted")}${remote},"connectionId":${random(999)},"connectionCount":${random(90)}}}`;
    }
    if (kind === 1) {
      return `${head("NETWORK", 51800, "client metadata")}${remote},"client":"conn1","doc":{"driver":{"name":"nodejs","version":"6.1.0"},"os":{"type":"Linux"}}}}`;
    }
    if (kind === 2) {
      return `${head("ACCESS", 5286306, "Successfully authenticated")}"client":"${`192.0.2.${random(6)}:4000`}","user":"app","db":"admin","mechanism":"SCRAM-SHA-256"}}`;
    }
    const name = pick(random, NAMES);
    const scans = random(3) === 0;
    const filter = scans
      ? `{"status":"open","createdAt":{"$gte":{"$date":"2026-01-01T00:00:00.000Z"}}}`
      : `{"owner":{"$oid":"${id(random)}"},"total":{"$gt":${random(900)}}}`;
    const command =
      random(3) === 0
        ? `"aggregate":"${name}","pipeline":[{"$match":${filter}},{"$group":{"_id":"$owner","count":{"$sum":1}}}],"cursor":{}`
        : `"find":"${name}","filter":${filter},"sort":{"createdAt":-1},"limit":20`;
    const docs = random(90000);
    return (
      `${head("COMMAND", 51803, "Slow query")}"type":"command","ns":"shop.${name}","command":{${command},` +
      `"lsid":{"id":{"$uuid":"${id(random)}"}},"$db":"shop"},` +
      `"planSummary":"${scans ? "COLLSCAN" : "IXSCAN { owner: 1 }"}","keysExamined":${scans ? 0 : docs},` +
      `"docsExamined":${docs},"hasSortStage":true,"nreturned":20,"queryShapeHash":"${id(random)}",` +
      `"reslen":${random(9999)},"locks":{"Global":{"acquireCount":{"r":${random(9)}}}},` +
      `"storage":{"data":{"bytesRead":${random(999999)},"timeReadingMicros":${random(9999)}}},` +
      `"cpuNanos":${random(99999999)},${remote},"protocol":"op_msg","durationMillis":${100 + random(3000)}}}`
    );
  },

  nginx(at, random) {
    const stamp = `${two(at.getUTCDate())}/Jan/2026:${clock(at)} +0000`;
    const path = `/${pick(random, ["api/", "shop/", "assets/"])}${pick(random, NAMES)}/${random(3) ? random(9999) : id(random)}`;
    const status = pick(random, STATUSES);
    const referrer = random(3) === 0 ? "-" : `https://shop.example/${pick(random, NAMES)}`;
    const agent = pick(random, [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "curl/8.5.0",
    ]);
    const timing = random(2) === 0 ? "" : ` rt=0.${random(900) + 100}`;
    return `192.0.2.${random(250)} - - [${stamp}] "${pick(random, ["GET", "GET", "POST"])} ${path} HTTP/1.1" ${status} ${random(90000)} "${referrer}" "${agent}"${timing}`;
  },
} satisfies Record<AppMode, (at: Date, random: Random) => string>;

/** A made-up log with the kinds of lines that real ones have. */
export function sampleLog(mode: AppMode): Uint8Array<ArrayBuffer> {
  let state = 1;
  const random: Random = (limit) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 12) % limit;
  };
  const step = DURATION_MS / LINES[mode];
  const lines = Array.from({ length: LINES[mode] }, (_, index) =>
    LINE_OF[mode](new Date(START + index * step), random),
  );
  return new TextEncoder().encode(`${lines.join("\n")}\n`);
}

const WARM_UP_MS = 250;

/**
 * Runs `pass` for a while, before the first import. Browsers start out with slow code and
 * optimize what runs often, for all workers that share a Wasm module, so the import is then as
 * fast as later ones. Stops as soon as `isBusy` says that one arrived.
 */
export async function warmUp(pass: () => void, isBusy: () => boolean): Promise<void> {
  const end = performance.now() + WARM_UP_MS;
  while (!isBusy() && performance.now() < end) {
    pass();
    // Lets the messages of an import in.
    await new Promise((resolve) => setTimeout(resolve));
  }
}
