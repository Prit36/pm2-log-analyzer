import { createSignal, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { DashboardPage, warmUpDashboards } from "./components/shell/DashboardPage";
import {
  anyLoaded,
  DropOverlay,
  FileInputs,
  MobileBar,
  PasteDialog,
  Toast,
} from "./components/shell/Overlays";
import { Preferences } from "./components/shell/Preferences";
import { Sidebar, StartBar } from "./components/shell/Sidebar";
import { Welcome } from "./components/shell/Welcome";
import { Presence } from "./components/ui/Presence";
import { LOG_KINDS, type LogKind } from "./logs/kind";
import { appState } from "./store/appStore";
import { isDesktop } from "./utils/platform";

warmUpDashboards();

/**
 * Mounts a dashboard the first time it is shown and then only hides it, so switching back is a
 * style change instead of rebuilding it (and its filters, tabs and selection stay).
 */
function KeepAlive(props: { kind: LogKind; children: JSX.Element }) {
  const active = () => appState.mode === props.kind;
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
          {/* One start page for every kind of log, so its tabs and colours can move between them. */}
          <Show when={anyLoaded()} fallback={<Welcome kind={appState.mode} />}>
            <For each={LOG_KINDS}>
              {(kind) => (
                <KeepAlive kind={kind}>
                  <DashboardPage kind={kind} />
                </KeepAlive>
              )}
            </For>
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
