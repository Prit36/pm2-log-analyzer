import { Match, Show, Switch } from "solid-js";
import { mongoState } from "../../store/mongoStore";
import { EventsView } from "./MongoEvents";
import { MongoFilterBar, MongoViewTabs } from "./MongoFilterBar";
import { MongoInspector } from "./MongoInspector";
import { MongoKpiRow } from "./MongoKpiRow";
import {
  ClientsView,
  CollectionsView,
  IndexesView,
  OperationsView,
  QueriesView,
  UsersView,
} from "./MongoViews";

export default function MongoDashboard() {
  const view = () => mongoState.activeView;
  return (
    <>
      <MongoViewTabs />
      {/* Server events are not queries, so the query totals and filters do not apply to them. */}
      <Show when={view() !== "events"}>
        <MongoKpiRow />
        <MongoFilterBar />
      </Show>
      <Switch>
        <Match when={view() === "queries"}>
          <QueriesView />
        </Match>
        <Match when={view() === "operations"}>
          <OperationsView />
        </Match>
        <Match when={view() === "indexes"}>
          <IndexesView />
        </Match>
        <Match when={view() === "collections"}>
          <CollectionsView />
        </Match>
        <Match when={view() === "users"}>
          <UsersView />
        </Match>
        <Match when={view() === "clients"}>
          <ClientsView />
        </Match>
        <Match when={view() === "events"}>
          <EventsView />
        </Match>
      </Switch>
      <MongoInspector />
    </>
  );
}
