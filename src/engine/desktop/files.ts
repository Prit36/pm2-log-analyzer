import { ARCHIVE_EXTENSIONS } from "../../logs/archives";
import { invoke } from "./host";

const EXTENSIONS = ["log", "txt", "json", ...ARCHIVE_EXTENSIONS, "bz2", "xz"];

/** Lets the user choose files or a folder. Gives their paths, none if the dialog was closed. */
export async function pickPaths(directory: boolean): Promise<string[]> {
  const extensions = directory ? [] : EXTENSIONS;
  return (await invoke<string[] | null>("pick_paths", { directory, extensions })) ?? [];
}

/** Reports the paths of files and folders dropped anywhere on the window. */
export function onPathsDropped(listener: (paths: string[]) => void): void {
  const intercept = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const { files } = event.dataTransfer;
    if (event.type !== "drop" || files.length === 0) return;
    // Pages cannot read a file's path, but WebView2 gives it to the window.
    void invoke<string[]>("dropped_paths", {}, files).then((paths) => {
      if (paths.length > 0) listener(paths);
    });
  };
  for (const type of ["dragenter", "dragover", "drop"] as const) {
    window.addEventListener(type, intercept, { capture: true });
  }
}
