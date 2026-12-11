import { createSignal, Match, Show, Switch } from "solid-js";
import { appModeState } from "./store/appModeStore";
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
  const [navOpen, setNavOpen] = createSignal(false);
  const [dragging, setDragging] = createSignal(false);

  return (
    <div
      class="flex h-full"
      onDragEnter={(e) => {
        // Tauri delivers file drops natively (disk paths, zero copy).
        if (!isTauri() && e.dataTransfer?.types.includes("Files")) setDragging(true);
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => e.preventDefault()}
    >
      <Sidebar open={navOpen()} onClose={() => setNavOpen(false)} />
      <div class="flex min-w-0 flex-1 flex-col">
        <MobileBar onMenu={() => setNavOpen(true)} />
        <main id="main" class="min-h-0 flex-1 overflow-y-auto">
          <Switch>
            <Match when={appModeState.mode === "mongo"}>
              <MongoAppView />
            </Match>
            <Match when={appModeState.mode === "nginx"}>
              <NginxAppView />
            </Match>
            <Match when={appModeState.mode === "pm2"}>
              <Pm2AppView />
            </Match>
          </Switch>
        </main>
      </div>
      <Show when={dragging()}>
        <DropOverlay onDone={() => setDragging(false)} />
      </Show>
      <FileInputs />
      <PasteDialog />
      <Toast />
    </div>
  );
}

export default App;
