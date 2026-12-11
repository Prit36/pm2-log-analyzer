import { lazy, Loading, Show } from "solid-js";
import { mongoState } from "../../store/mongoStore";
import { whenIdle } from "../../utils/idle";
import { Welcome } from "../ui/Welcome";

// Own chunk, preloaded at idle (see Pm2AppView).
const MongoDashboard = lazy(() => import("./MongoDashboard"));
whenIdle(() => void MongoDashboard.preload());

const MONGO_EXAMPLE =
  '{"t":{"$date":"2026-09-10T08:12:01Z"},"msg":"Slow query","attr":{"ns":"app.orders","durationMillis":742}}';

export function MongoAppView() {
  return (
    <Show
      when={mongoState.hasData}
      fallback={
        <Welcome
          mode="mongo"
          title="MongoDB slow queries"
          formats="mongod JSON logs (4.4 and later) as .log or .json, or archives of them. Slow-query lines are grouped into query shapes with index suggestions. Everything is parsed on this device."
          example={MONGO_EXAMPLE}
          panels={["Query patterns", "Slow queries over time"]}
        />
      }
    >
      <Loading>
        <MongoDashboard />
      </Loading>
    </Show>
  );
}
