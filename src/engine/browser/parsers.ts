import type { LogKind } from "../../logs/kind";
import { WorkerThread } from "../../workers/rpc";
import type { MongoParser } from "../../workers/parsers/mongoWorker";
import MongoWorker from "../../workers/parsers/mongoWorker.ts?worker";
import type { NginxParser } from "../../workers/parsers/nginxWorker";
import NginxWorker from "../../workers/parsers/nginxWorker.ts?worker";
import type { Pm2Parser } from "../../workers/parsers/pm2Worker";
import Pm2Worker from "../../workers/parsers/pm2Worker.ts?worker";

/** Has the logs of one kind. It tells how many bytes of files it parsed. */
type Thread<Parser> = WorkerThread<Parser, number>;
type Parsers = { pm2: Thread<Pm2Parser>; mongo: Thread<MongoParser>; nginx: Thread<NginxParser> };

const start: { [Kind in LogKind]: () => Parsers[Kind] } = {
  pm2: () => new WorkerThread(new Pm2Worker()),
  mongo: () => new WorkerThread(new MongoWorker()),
  nginx: () => new WorkerThread(new NginxWorker()),
};

/** Starts a parser. */
export function startParser<Kind extends LogKind>(kind: Kind): Parsers[Kind] {
  return start[kind]();
}

const running: Partial<Parsers> = {};

/** The parser with the loaded logs of a kind. */
export function parserOf<Kind extends LogKind>(kind: Kind): Parsers[Kind] {
  const known: Partial<Parsers>[Kind] = running[kind];
  // One that crashed has lost its logs, and answers nothing any more.
  if (known && !known.hasFailed) return known;
  return (running[kind] = startParser(kind));
}
