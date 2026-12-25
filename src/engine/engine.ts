import type { LogFile } from "../logs/logFile";
import type { LogKind } from "../logs/kind";
import type {
  MongoDetail,
  MongoDetailKind,
  MongoFilters,
  MongoLogLine,
  MongoLogQuery,
  MongoResult,
  MongoUserLog,
} from "../mongo/types";
import type { NginxFilters, NginxResult } from "../nginx/types";
import type {
  EndpointDetail,
  EndpointQuery,
  EndpointTimeline,
  Pm2Filters,
  Pm2Result,
} from "../pm2/types";

/** Which lines the report on a kind of logs is about, and how they are grouped. */
export type Filters = { pm2: Pm2Filters; mongo: MongoFilters; nginx: NginxFilters };
/** The report on all loaded logs of a kind. */
export type Reports = { pm2: Pm2Result; mongo: MongoResult; nginx: NginxResult };

/** The logs of an import, by kind. */
export type LoadedLogs = {
  [Kind in LogKind]?: { report: Reports[Kind]; files: LogFile[] };
};

/** A file, or in the desktop app the path of a file or folder. */
export type LogSource = File | string;

export type ImportOptions = {
  /** Adds the logs to the loaded ones of their kinds, instead of taking their place. */
  append: boolean;
  filters: Filters;
  /** What a file is taken for that no rule knows. The desktop app takes it for a PM2 log. */
  unknownKind: LogKind;
  onProgress: (percent: number) => void;
  /** The engine lost logs it had already reported, including any earlier appends. */
  onLogsLost: (kind: LogKind) => void;
  /**
   * The logs of a kind are loaded. This can come after `cancel`, if they were by then, but not
   * after the logs of a newer import. `files` are those of this import; pasted text has none.
   */
  onReport: <Kind extends LogKind>(kind: Kind, report: Reports[Kind], files: LogFile[]) => void;
};

export type ImportSummary = {
  /** Files and archive entries that could not be read, or only in part. */
  unread: { name: string; error: string }[];
  /** The kinds of the loaded logs that some of the files are copies of. */
  alreadyIn: LogKind[];
  wallMs: number;
};

/**
 * Has the loaded logs and reports on them. Logs of a kind that an import has none of stay loaded.
 */
export interface LogEngine {
  /** Runs one import at a time: a new one cancels the one before, which gives `undefined`. */
  importFiles(sources: LogSource[], options: ImportOptions): Promise<ImportSummary | undefined>;
  importText(
    kind: LogKind,
    text: string,
    options: ImportOptions,
  ): Promise<ImportSummary | undefined>;
  /** Stops the running import. What it did not load yet is forgotten. */
  cancel(): void;
  /** Forgets the logs of a kind, and stops the running import, which may add some. */
  clear(kind: LogKind): void;

  report<Kind extends LogKind>(kind: Kind, filters: Filters[Kind]): Promise<Reports[Kind]>;
  endpointTimeline(query: EndpointQuery): Promise<EndpointTimeline>;
  endpointDetail(query: EndpointQuery): Promise<EndpointDetail>;
  mongoDetail(
    filters: MongoFilters,
    kind: MongoDetailKind,
    key: string,
  ): Promise<MongoDetail | null>;
  mongoUserLog(filters: MongoFilters, query: MongoLogQuery): Promise<MongoUserLog | null>;
  mongoLogLine(kind: "query" | "event", index: number): Promise<MongoLogLine | null>;

  /** Gets ready for the first import, and gives the report on a made-up log. */
  warmUp<Kind extends LogKind>(kind: Kind, filters: Filters[Kind]): Promise<Reports[Kind]>;
}
