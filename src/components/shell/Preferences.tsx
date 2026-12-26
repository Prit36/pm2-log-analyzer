import { lazy, Loading } from "solid-js";
import { preferencesState, preferencesStore } from "../../preferences/preferences";
import { whenIdle } from "../../utils/idle";
import { Presence } from "../ui/Presence";

const PreferencesDialog = lazy(() => import("./PreferencesDialog"));
whenIdle(() => void PreferencesDialog.preload());

const { setOpen } = preferencesStore.getState();

window.addEventListener("keydown", (e) => {
  if (e.key !== "," || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
  e.preventDefault();
  setOpen(!preferencesStore.getState().open);
});

export function Preferences() {
  return (
    <Loading>
      <Presence when={preferencesState.open}>{() => <PreferencesDialog />}</Presence>
    </Loading>
  );
}
