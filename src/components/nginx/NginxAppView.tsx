import { lazy, Loading, Show } from "solid-js";
import { nginxState } from "../../store/nginxStore";
import { whenIdle } from "../../utils/idle";
import { Welcome } from "../ui/Welcome";

// Own chunk, preloaded at idle (see Pm2AppView).
const NginxDashboard = lazy(() => import("./NginxDashboard"));
whenIdle(() => void NginxDashboard.preload());

const NGINX_EXAMPLE =
  '203.0.113.7 - - [13/Oct/2026:12:33:59 +0400] "GET /api/orders HTTP/1.1" 200 866 "-" "Mozilla/5.0" rt=0.845 urt=0.842';

export function NginxAppView() {
  return (
    <Show
      when={nginxState.result}
      fallback={
        <Welcome
          mode="nginx"
          title="Nginx access logs"
          formats="Combined-format access logs, optionally with rt= and urt= timings, as plain files or archives. Rotated and gzipped logs can be dropped together. Everything is parsed on this device."
          example={NGINX_EXAMPLE}
          panels={["Endpoints", "Requests over time"]}
        />
      }
    >
      {(result) => (
        <Loading>
          <NginxDashboard result={result()} />
        </Loading>
      )}
    </Show>
  );
}
