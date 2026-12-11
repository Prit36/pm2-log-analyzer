import { lazy, Loading, Show } from "solid-js";
import { analysisState } from "../store/analysisStore";
import { whenIdle } from "../utils/idle";
import { Welcome } from "./ui/Welcome";

// The dashboard is its own chunk so first paint only needs the shell and this welcome
// screen; it is fetched at idle, well before a parse can finish.
const Pm2Dashboard = lazy(() => import("./Pm2Dashboard"));
whenIdle(() => void Pm2Dashboard.preload());

const PM2_EXAMPLE = "2026-07-24T00:00:10: GET /api/orders/7f3a 200 142.5 ms - 512";

export function Pm2AppView() {
  return (
    <Show
      when={analysisState.hasData}
      fallback={
        <Welcome
          mode="pm2"
          title="PM2 API logs"
          formats="PM2 out/error logs as .log or .txt, or zipped, gzipped, RAR, 7z and TAR archives of them. Everything is parsed on this device."
          example={PM2_EXAMPLE}
          panels={["Endpoints", "Requests over time"]}
        />
      }
    >
      <Loading>
        <Pm2Dashboard />
      </Loading>
    </Show>
  );
}
