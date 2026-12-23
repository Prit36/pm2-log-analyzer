import { lazy, Loading, Show } from "solid-js";
import { warmUpNginx } from "../../hooks/useNginxParserWorker";
import { nginxState, nginxStore } from "../../store/nginxStore";
import { warmUpView } from "../ui/warmUpView";
import { Welcome } from "../ui/Welcome";

// Own chunk, preloaded at idle (see Pm2AppView).
const NginxDashboard = lazy(() => import("./NginxDashboard"));
warmUpView(NginxDashboard, nginxStore, warmUpNginx);

export function NginxAppView() {
  return (
    <Show when={nginxState.hasData && nginxState.result} fallback={<Welcome mode="nginx" />}>
      {(result) => (
        <Loading>
          <NginxDashboard result={result()} />
        </Loading>
      )}
    </Show>
  );
}
