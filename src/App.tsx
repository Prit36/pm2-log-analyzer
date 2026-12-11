import { useState } from "react";
import { useAppModeStore } from "./store/appModeStore";
import { isTauri } from "./utils/platform";
import { Sidebar } from "./components/shell/Sidebar";
import {
  DropOverlay,
  FileInputs,
  MobileBar,
  PasteDialog,
  Toast,
} from "./components/shell/Overlays";
import { Pm2AppView } from "./components/Pm2AppView";
import { MongoAppView } from "./components/mongo/MongoAppView";
import { NginxAppView } from "./components/nginx/NginxAppView";

export function App() {
  const mode = useAppModeStore((s) => s.mode);
  const [navOpen, setNavOpen] = useState(false);
  const [dragging, setDragging] = useState(false);

  return (
    <div
      className="flex h-full"
      onDragEnter={(e) => {
        // Tauri delivers file drops natively (disk paths, zero copy).
        if (!isTauri() && e.dataTransfer.types.includes("Files")) setDragging(true);
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => e.preventDefault()}
    >
      <Sidebar open={navOpen} onClose={() => setNavOpen(false)} />
      <div className="flex min-w-0 flex-1 flex-col">
        <MobileBar onMenu={() => setNavOpen(true)} />
        <main id="main" className="min-h-0 flex-1 overflow-y-auto">
          {mode === "mongo" ? (
            <MongoAppView />
          ) : mode === "nginx" ? (
            <NginxAppView />
          ) : (
            <Pm2AppView />
          )}
        </main>
      </div>
      {dragging && <DropOverlay onDone={() => setDragging(false)} />}
      <FileInputs mode={mode} />
      <PasteDialog />
      <Toast />
    </div>
  );
}

export default App;
