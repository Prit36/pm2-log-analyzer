import { lazy, Loading, Show } from "solid-js";
import { mongoState } from "../../store/mongoStore";
import { whenIdle } from "../../utils/idle";
import { Welcome } from "../ui/Welcome";

// Own chunk, preloaded at idle (see Pm2AppView).
const MongoDashboard = lazy(() => import("./MongoDashboard"));
whenIdle(() => void MongoDashboard.preload());

export function MongoAppView() {
  return (
    <Show
      when={mongoState.hasData}
      fallback={<Welcome mode="mongo" title="MongoDB slow queries" />}
    >
      <Loading>
        <MongoDashboard />
      </Loading>
    </Show>
  );
}
