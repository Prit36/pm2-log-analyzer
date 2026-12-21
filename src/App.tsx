import { createSignal, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { appModeState, type AppMode } from "./store/appModeStore";
import { isDesktop } from "./utils/platform";
import { Sidebar, StartBar } from "./components/shell/Sidebar";
import {
  anyLoaded,
  DropOverlay,
  FileInputs,
  MobileBar,
  PasteDialog,
  Toast,
} from "./components/shell/Overlays";
import { Preferences } from "./components/shell/Preferences";
import { Pm2AppView } from "./components/Pm2AppView";
import { MongoAppView } from "./components/mongo/MongoAppView";
import { NginxAppView } from "./components/nginx/NginxAppView";
import { Presence } from "./components/ui/Presence";
import { Welcome } from "./components/ui/Welcome";

/**
 * Mounts a mode view the first time it is shown and then only hides it, so switching back is a
 * style change instead of rebuilding the dashboard (and its filters, tabs and selection stay).
 */
function KeepAlive(props: { mode: AppMode; children: JSX.Element }) {
  const active = () => appModeState.mode === props.mode;
  let seen = false;
  return (
    <Show when={(seen ||= active())}>
      <div class="contents" hidden={!active()}>
        {props.children}
      </div>
    </Show>
  );
}

export function App() {
  const [navOpen, setNavOpen] = createSignal(false);
  const [dragging, setDragging] = createSignal(false);

  return (
    <div
      class="flex h-full"
      onDragEnter={(e) => {
        // The desktop app receives file drops natively (disk paths, zero copy).
        if (!isDesktop() && e.dataTransfer?.types.includes("Files")) setDragging(true);
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => e.preventDefault()}
    >
      <Show when={anyLoaded()}>
        <Sidebar open={navOpen()} onClose={() => setNavOpen(false)} />
      </Show>
      <div class="flex min-w-0 flex-1 flex-col">
        <Show when={anyLoaded()} fallback={<StartBar />}>
          <MobileBar onMenu={() => setNavOpen(true)} />
        </Show>
        <main id="main" class="min-h-0 flex-1 overflow-y-auto">
          {/* One start page for every log type, so its tabs and colours can move between them. */}
          <Show when={anyLoaded()} fallback={<Welcome mode={appModeState.mode} />}>
            <KeepAlive mode="pm2">
              <Pm2AppView />
            </KeepAlive>
            <KeepAlive mode="mongo">
              <MongoAppView />
            </KeepAlive>
            <KeepAlive mode="nginx">
              <NginxAppView />
            </KeepAlive>
          </Show>
        </main>
      </div>
      <Presence when={dragging()}>
        {() => <DropOverlay onDone={() => setDragging(false)} />}
      </Presence>
      <FileInputs />
      <PasteDialog />
      <Preferences />
      <Toast />
    </div>
  );
}

export default App;
