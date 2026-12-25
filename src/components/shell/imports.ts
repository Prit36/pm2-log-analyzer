/** How the user picks what to import: from the disk or the clipboard. */

import { onPathsDropped, pickPaths } from "../../engine/desktop/files";
import type { LogKind } from "../../logs/kind";
import { formatBytes } from "../../preferences/numbers";
import { offerUpload } from "../../session/bench";
import { importFiles, importText } from "../../session/imports";
import { appStore } from "../../store/appStore";
import { errorMessage } from "../../utils/errors";
import { isDesktop } from "../../utils/platform";

export const PASTE_LIMIT_BYTES = 8 * 1024 * 1024;

const { setPasteOpen, showToast } = appStore.getState();

/** The hidden file pickers of the page, and what the opened one is for. */
const picker: {
  append: boolean;
  file: HTMLInputElement | null;
  folder: HTMLInputElement | null;
} = { append: false, file: null, folder: null };

export function bindFileInput(el: HTMLInputElement | null): void {
  picker.file = el;
}

export function bindFolderInput(el: HTMLInputElement | null): void {
  el?.setAttribute("webkitdirectory", "");
  picker.folder = el;
}

/** Lets the user choose files, or a folder, that are then imported. */
export async function chooseFiles(append: boolean, isFolder = false): Promise<void> {
  if (!isDesktop()) {
    picker.append = append;
    (isFolder ? picker.folder : picker.file)?.click();
    return;
  }
  try {
    const paths = await pickPaths(isFolder);
    if (paths.length > 0) await importFiles(paths, append);
  } catch (error) {
    showToast(errorMessage(error));
  }
}

export function onFilesChosen(event: Event & { currentTarget: HTMLInputElement }): void {
  const input = event.currentTarget;
  const files = [...(input.files ?? [])];
  input.value = "";
  if (files.length > 0) void importFiles(files, picker.append);
}

/** Imports pasted lines if there are any, and not too many. */
export function submitPaste(kind: LogKind, text: string): void {
  const lines = text.trim();
  const bytes = new Blob([lines]).size;
  if (!lines) showToast("Paste some log lines first");
  else if (bytes > PASTE_LIMIT_BYTES) {
    showToast(`Paste is ${formatBytes(bytes)}; save it as a file and upload it instead`);
  } else {
    setPasteOpen(false);
    void importText(kind, lines);
  }
}

if (isDesktop()) {
  const upload = (paths: string[]) => importFiles(paths, false);
  onPathsDropped((paths) => void upload(paths));
  offerUpload(upload);
}
