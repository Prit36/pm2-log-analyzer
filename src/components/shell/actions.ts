import type { ChangeEvent } from "react";
import { useAppModeStore, type AppMode } from "../../store/appModeStore";
import { useAnalysisStore } from "../../store/analysisStore";
import { useMongoStore } from "../../store/mongoStore";
import { useNginxStore } from "../../store/nginxStore";
import { cancel as cancelPm2, clear as clearPm2, parseText } from "../../hooks/useParserWorker";
import { cancelMongo, clearMongo, parseMongoText } from "../../hooks/useMongoParserWorker";
import { cancelNginx, clearNginx, parseNginxText } from "../../hooks/useNginxParserWorker";
import { filterValidFiles, handleLogFilesUpload } from "../../utils/zipExtractor";
import { isTauri } from "../../utils/platform";
import {
  handleNativePathsUpload,
  pickNativeDirectory,
  pickNativeFiles,
} from "../../services/nativeBridge";
import { exportSpreadsheetData } from "../../utils/exportSpreadsheet";
import { exportMongoSpreadsheet } from "../../mongo/mongoExport";
import { exportNginxSpreadsheet } from "../../nginx/exportNginx";
import { formatBytes } from "../../utils/format";

export type UploadMode = "replace" | "append";

export const PASTE_LIMIT_BYTES = 8 * 1024 * 1024;

const STORES = {
  pm2: useAnalysisStore,
  mongo: useMongoStore,
  nginx: useNginxStore,
} as const;

function currentMode(): AppMode {
  return useAppModeStore.getState().mode;
}

export function toast(message: string) {
  STORES[currentMode()].getState().showToast(message);
}

function report(error: Error | string) {
  const message = error instanceof Error ? error.message : error;
  STORES[currentMode()].getState().setError(message);
  toast(message);
}

/** Uploads are routed by content, so every mode shares one entry point. */
export async function uploadFiles(
  files: File[],
  mode: UploadMode,
  allowUnknownFiles = true,
): Promise<void> {
  const valid = filterValidFiles(files, allowUnknownFiles);
  if (valid.length === 0) {
    toast("Choose log, text or archive files (.log, .txt, .json, .gz, .zip, .rar, .7z, .tar)");
    return;
  }
  const append = mode === "append" && STORES[currentMode()].getState().hasData;
  try {
    await handleLogFilesUpload(valid, append ? "append" : "replace");
  } catch (error) {
    report(error instanceof Error ? error : String(error));
  }
}

type PickerState = {
  mode: UploadMode;
  file: HTMLInputElement | null;
  folder: HTMLInputElement | null;
};

const picker: PickerState = { mode: "replace", file: null, folder: null };

export function bindFileInput(el: HTMLInputElement | null) {
  picker.file = el;
}

export function bindFolderInput(el: HTMLInputElement | null) {
  el?.setAttribute("webkitdirectory", "");
  picker.folder = el;
}

export function chooseFiles(mode: UploadMode, folder = false) {
  if (isTauri()) {
    void (async () => {
      try {
        const picked = folder ? await pickNativeDirectory() : await pickNativeFiles();
        if (!picked) return;
        const paths = Array.isArray(picked) ? picked : [picked];
        if (paths.length > 0) await handleNativePathsUpload(paths, mode);
      } catch (error) {
        report(error instanceof Error ? error : String(error));
      }
    })();
    return;
  }
  picker.mode = mode;
  (folder ? picker.folder : picker.file)?.click();
}

export function onFilesChosen(event: ChangeEvent<HTMLInputElement>) {
  const isFolder = event.target.hasAttribute("webkitdirectory");
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  const mode = picker.mode;
  picker.mode = "replace";
  void uploadFiles(files, mode, !isFolder);
}

export function openPaste(open: boolean) {
  STORES[currentMode()].getState().setPasteOpen(open);
}

/** Returns true when the paste was accepted and parsing started. */
export function submitPaste(mode: AppMode, text: string): boolean {
  if (!text.trim()) {
    toast("Paste some log lines first");
    return false;
  }
  const bytes = new Blob([text]).size;
  if (bytes > PASTE_LIMIT_BYTES) {
    toast(`Paste is ${formatBytes(bytes)}; save it as a file and upload it instead`);
    return false;
  }
  if (mode === "pm2") {
    useAnalysisStore.getState().setSourcePaste();
    void parseText(text.trim());
  } else if (mode === "mongo") {
    useMongoStore.getState().setSourcePaste();
    void parseMongoText(text);
  } else {
    parseNginxText(text).catch((error) => report(error instanceof Error ? error : String(error)));
  }
  STORES[mode].getState().setPasteOpen(false);
  return true;
}

export function cancelParse(mode: AppMode) {
  if (mode === "pm2") cancelPm2();
  else if (mode === "mongo") cancelMongo();
  else cancelNginx();
}

export function clearMode(mode: AppMode) {
  if (mode === "pm2") clearPm2();
  else if (mode === "mongo") clearMongo();
  else clearNginx();
}

export function exportMode(mode: AppMode) {
  if (mode === "pm2") void exportSpreadsheetData();
  else if (mode === "mongo") {
    const result = useMongoStore.getState().result;
    if (result) void exportMongoSpreadsheet(result);
  } else void exportNginxSpreadsheet();
}

export function scrollToSection(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
}
