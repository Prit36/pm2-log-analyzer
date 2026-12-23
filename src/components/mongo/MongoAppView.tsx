import { lazy, Loading, Show } from "solid-js";
import { warmUpMongo } from "../../hooks/useMongoParserWorker";
import { mongoState, mongoStore } from "../../store/mongoStore";
import { warmUpView } from "../ui/warmUpView";
import { Welcome } from "../ui/Welcome";

// Own chunk, preloaded at idle (see Pm2AppView).
const MongoDashboard = lazy(() => import("./MongoDashboard"));
warmUpView(MongoDashboard, mongoStore, warmUpMongo);

export function MongoAppView() {
  return (
    <Show when={mongoState.hasData} fallback={<Welcome mode="mongo" />}>
      <Loading>
        <MongoDashboard />
      </Loading>
    </Show>
  );
}
