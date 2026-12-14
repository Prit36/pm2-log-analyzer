import { lazy, Loading, Show } from "solid-js";
import { analysisState } from "../store/analysisStore";
import { whenIdle } from "../utils/idle";
import { Welcome } from "./ui/Welcome";

// The dashboard is its own chunk so first paint only needs the shell and this welcome
// screen; it is fetched at idle, well before a parse can finish.
const Pm2Dashboard = lazy(() => import("./Pm2Dashboard"));
whenIdle(() => void Pm2Dashboard.preload());
// The dashboard's number font: loading it on first use would lay the page out twice.
whenIdle(() => {
  for (const weight of [400, 500, 600]) void document.fonts.load(`${weight} 1em "IBM Plex Mono"`);
});

export function Pm2AppView() {
  return (
    <Show when={analysisState.hasData} fallback={<Welcome mode="pm2" />}>
      <Loading>
        <Pm2Dashboard />
      </Loading>
    </Show>
  );
}
