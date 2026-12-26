/** Builds a report, names its file and saves it. */
import type { LogKind } from "../logs/kind";
import type { LogFile } from "../logs/logFile";
import { formatBytes, plural } from "../preferences/numbers";
import { appStore } from "../store/appStore";
import { LOG_STORES } from "../store/stores";
import { createKit, design, KIND_NAME, type Kit } from "./kit";
import { buildXlsx, downloadXlsx } from "./xlsx";

let isExporting = false;

type ReportInfo = {
  title: string;
  subject: string;
  /** The start of the file's name, which ends with the time. */
  fileName: string;
  /** Said once the file is saved. */
  done?: string;
};

/** Builds a workbook, saves it and says so. */
export async function saveWorkbook(
  kind: LogKind,
  { title, subject, fileName, done = "Excel report downloaded" }: ReportInfo,
  build: (kit: Kit) => Promise<void>,
): Promise<void> {
  if (isExporting) return;
  isExporting = true;
  const { showToast } = appStore.getState();
  try {
    const blob = await buildXlsx(design(kind, title, subject), (book) =>
      build(createKit(book, kind)),
    );
    downloadXlsx(blob, `${fileName}-${fileStamp()}.xlsx`);
    showToast(done);
  } catch (error) {
    console.error(error);
    showToast("Excel export failed");
  } finally {
    isExporting = false;
  }
}

/** Saves the report on the loaded logs of a kind. */
export function saveReport(
  kind: LogKind,
  fileName: string,
  files: LogFile[],
  build: (kit: Kit, from: SourceInfo) => Promise<void>,
): Promise<void> {
  const from = sourceInfo(files);
  const title = `${KIND_NAME[kind]} report · ${from.title}`;
  return saveWorkbook(kind, { title, subject: from.title, fileName }, (kit) => build(kit, from));
}

/** For a report that asks the engine: fails if other logs were loaded since it began with `files`. */
export function expectSameLogs(kind: LogKind, files: LogFile[]): void {
  if (LOG_STORES[kind].getState().files !== files) {
    throw new Error("The logs changed during the export");
  }
}

export const nothingToExport = () => appStore.getState().showToast("Nothing to export yet");

export type SourceInfo = { title: string; meta: string[] };

/** What was loaded: a file name, a count of files, or pasted lines, and its size. */
export function sourceInfo(files: LogFile[]): SourceInfo {
  const size = files.reduce((sum, file) => sum + file.size, 0);
  const title =
    files.length === 0
      ? "Pasted lines"
      : files.length === 1
        ? files[0]!.name
        : plural(files.length, "log file");
  return { title, meta: size > 0 ? [formatBytes(size)] : [] };
}

/** The time as "2026-12-21-1405". */
function fileStamp(): string {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16).replace("T", "-").replace(":", "");
}

/** A name safe in a file name. */
export function slug(text: string, max = 60): string {
  return (
    text
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, max) || "root"
  );
}
