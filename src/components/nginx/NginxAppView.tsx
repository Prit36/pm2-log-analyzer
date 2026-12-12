import { lazy, Loading, Show } from "solid-js";
import { nginxState } from "../../store/nginxStore";
import { whenIdle } from "../../utils/idle";
import { Welcome } from "../ui/Welcome";

// Own chunk, preloaded at idle (see Pm2AppView).
const NginxDashboard = lazy(() => import("./NginxDashboard"));
whenIdle(() => void NginxDashboard.preload());

export function NginxAppView() {
  return (
    <Show when={nginxState.result} fallback={<Welcome mode="nginx" title="Nginx access logs" />}>
      {(result) => (
        <Loading>
          <NginxDashboard result={result()} />
        </Loading>
      )}
    </Show>
  );
}
