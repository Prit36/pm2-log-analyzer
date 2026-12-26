import { applyFilters } from "../../session/reports";
import { createMemo, isPending, Loading, Match, Show, Switch } from "solid-js";
import { Filter } from "../ui/icons";
import { fetchMongoDetail } from "../../session/details";
import { clientLabel, indexLabel, userLabel } from "../../mongo/describe";
import type { MongoDetailKind, MongoFilters, MongoSelection } from "../../mongo/types";
import { mongoState, mongoStore, collectionLabel } from "../../store/mongoStore";
import { cn } from "../../utils/cn";
import { Inspector, InspectorStats, type InspectorPosition } from "../ui/Inspector";
import { Presence } from "../ui/Presence";
import { MongoTimeline } from "./MongoCharts";
import { eventRows, SeverityTag } from "./MongoEvents";
import {
  CommandCard,
  DurationCard,
  EventBody,
  findShape,
  Note,
  OperationBody,
  PlansCard,
  RankedCard,
  RunsCard,
  ShapeCard,
  ShapesCard,
  statsFor,
  SuggestionBody,
  TimeSplit,
} from "./MongoInspectorCards";
import { OpTag } from "./MongoTags";
import { findUser, UserBody, UserTabs, userTab } from "./MongoUser";
import { indexKey, suggestionKey, tables } from "./tables";

const { select, drill, drawerBack } = mongoStore.getState();

const NOUNS = {
  shape: "Query",
  collection: "Collection",
  client: "Client",
  user: "User",
  index: "Index",
  suggestion: "Missing index",
  operation: "Run",
  event: "Event",
} satisfies Record<MongoSelection["kind"], string>;

/** The rows of the table a selection comes from, in table order. */
function siblings(kind: MongoSelection["kind"]): MongoSelection[] {
  switch (kind) {
    case "shape":
      return tables.shape.rows().map(({ id }) => ({ kind, key: id }));
    case "collection":
      return tables.collection.rows().map(({ ns }) => ({ kind, key: ns }));
    case "client":
      return tables.client.rows().map(({ name }) => ({ kind, key: name }));
    case "user":
      return tables.user.rows().map(({ name }) => ({ kind, key: name }));
    case "index":
      return tables.index.rows().map((row) => ({ kind, key: indexKey(row) }));
    case "suggestion":
      return tables.suggestion
        .rows()
        .map((row) => ({ kind, key: suggestionKey(row), suggestion: row }));
    case "operation":
      return (mongoState.result?.operations ?? []).map((row) => ({
        kind,
        key: String(row.row),
        operation: row,
      }));
    case "event":
      return eventRows().map(({ index }) => ({ kind, key: String(index) }));
  }
}

/** The drawer for the row selected in any of the MongoDB views. */
export function MongoInspector() {
  return (
    <Presence when={mongoState.drawer.length > 0 && mongoState.drawer}>
      {(stack) => <Drawer selection={stack().at(-1)!} depth={stack().length} />}
    </Presence>
  );
}

function Drawer(props: { selection: MongoSelection; depth: number }) {
  const nested = () => props.depth > 1;
  const position = createMemo((): InspectorPosition | undefined => {
    if (nested()) return undefined;
    const rows = siblings(props.selection.kind);
    const index = rows.findIndex((row) => row.key === props.selection.key);
    if (index < 0) return undefined;
    const open = (row: MongoSelection | undefined) => row && (() => select(row));
    return {
      index,
      total: rows.length,
      prev: open(rows[index - 1]),
      next: open(rows[index + 1]),
    };
  });
  return (
    <Inspector
      noun={NOUNS[props.selection.kind]}
      position={position()}
      page={`${props.depth} ${props.selection.kind === "user" ? userTab(props.selection.key) : ""}`}
      onBack={nested() ? drawerBack : undefined}
      onClose={() => select(null)}
      title={<Title selection={props.selection} />}
    >
      <Body selection={props.selection} />
    </Inspector>
  );
}

const findEvent = (key: string) =>
  mongoState.result?.events.find((event) => String(event.index) === key);

type TitleParts = { op?: string; severity?: string; ns?: string; text?: string; db?: string };

function titleParts(s: MongoSelection): TitleParts {
  switch (s.kind) {
    case "shape": {
      const shape = findShape(s.key);
      return { op: shape?.op ?? "", ns: shape?.ns ?? "" };
    }
    case "operation":
      return { op: s.operation.op, ns: s.operation.ns };
    case "collection":
      return { text: collectionLabel(s.key) };
    case "client":
      return { text: clientLabel(s.key) };
    case "user":
      return { text: userLabel(s.key), db: findUser(s.key)?.db ?? "" };
    case "event": {
      const event = findEvent(s.key);
      return { severity: event?.severity ?? "", text: event?.message ?? "" };
    }
    case "index":
    case "suggestion": {
      const bar = s.key.indexOf("|");
      return { ns: s.key.slice(0, bar), text: indexLabel(s.key.slice(bar + 1)) };
    }
  }
}

const titleClass =
  "text-[15px] leading-6 font-semibold break-all text-slate-900 dark:text-slate-100";

function Title(props: { selection: MongoSelection }) {
  const parts = createMemo(() => titleParts(props.selection));
  return (
    <>
      <div class={cn("flex items-start gap-2", props.selection.kind === "user" && "min-h-7")}>
        <div class="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
          <Show when={parts().op}>{(op) => <OpTag op={op()} />}</Show>
          <Show when={parts().severity}>{(severity) => <SeverityTag severity={severity()} />}</Show>
          <Show when={parts().ns}>
            {(ns) => (
              <button
                type="button"
                title={`Open ${ns()}`}
                onClick={() => drill({ kind: "collection", key: ns() })}
                class={cn(titleClass, "text-left hover:underline")}
              >
                {collectionLabel(ns())}
              </button>
            )}
          </Show>
          <Show when={parts().text}>
            <h2
              class={
                parts().ns
                  ? "w-full font-mono-data text-[13px] leading-5 break-words text-slate-600 dark:text-slate-300"
                  : cn(titleClass, "break-words")
              }
            >
              {parts().text}
            </h2>
          </Show>
          <Show when={parts().db}>
            <span class="text-xs text-slate-500 dark:text-slate-400">{parts().db}</span>
          </Show>
        </div>
        <Switch>
          <Match when={props.selection.kind === "collection"}>
            <FilterButton field="collection" value={props.selection.key} />
          </Match>
          <Match when={props.selection.kind === "client" && props.selection.key}>
            <FilterButton field="client" value={props.selection.key} />
          </Match>
          <Match when={props.selection.kind === "user" && props.selection.key}>
            <FilterButton field="user" value={props.selection.key} />
          </Match>
        </Switch>
      </div>
      <Show when={props.selection.kind === "user"}>
        <UserTabs name={props.selection.key} />
      </Show>
    </>
  );
}

/** Narrows the whole dashboard to the open row, or widens it again. */
function FilterButton(props: { field: "collection" | "client" | "user"; value: string }) {
  const active = () => mongoState.filters[props.field] === props.value;
  return (
    <button
      type="button"
      onClick={() => {
        const patch: Partial<MongoFilters> = { [props.field]: active() ? "all" : props.value };
        applyFilters("mongo", patch);
      }}
      class="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-slate-200 px-2 text-xs font-medium text-slate-700 transition active:scale-[0.97] hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
    >
      <Filter class="size-3.5" aria-hidden="true" />
      {active() ? "Clear filter" : "Filter"}
    </button>
  );
}

const DETAIL_KINDS: MongoDetailKind[] = ["shape", "collection", "client", "index"];

function Body(props: { selection: MongoSelection }) {
  const operation = () =>
    props.selection.kind === "operation" ? props.selection.operation : undefined;
  const suggestion = () =>
    props.selection.kind === "suggestion" ? props.selection.suggestion : undefined;
  const event = () =>
    props.selection.kind === "event" ? findEvent(props.selection.key) : undefined;
  return (
    <Switch>
      <Match when={operation()}>{(row) => <OperationBody operation={row()} />}</Match>
      <Match when={suggestion()}>{(row) => <SuggestionBody suggestion={row()} />}</Match>
      <Match when={event()}>{(row) => <EventBody event={row()} />}</Match>
      <Match when={props.selection.kind === "user" && props.selection}>
        {(user) => <UserBody selection={user()} />}
      </Match>
      <Match when={DETAIL_KINDS.find((kind) => kind === props.selection.kind)}>
        {(kind) => <DetailBody kind={kind()} key={props.selection.key} />}
      </Match>
    </Switch>
  );
}

function DetailBody(props: { kind: MongoDetailKind; key: string }) {
  // Asked of the parser for each row; new filters bring a new result, which asks again.
  const detail = createMemo(() => {
    void mongoState.result;
    return fetchMongoDetail(props.kind, props.key).catch(() => null);
  });
  const shape = () => (props.kind === "shape" ? findShape(props.key) : undefined);
  return (
    <Loading
      fallback={
        <div class="animate-late">
          <Note text="Loading…" />
        </div>
      }
    >
      <Show when={detail()} fallback={<Note text="No slow queries match these filters." />}>
        {(d) => (
          <div
            class={cn(
              "flex animate-fade flex-col gap-3 transition-opacity",
              isPending(() => detail()) && "opacity-60",
            )}
          >
            <InspectorStats items={statsFor(d().summary)} />
            <Show when={shape()}>{(s) => <ShapeCard shape={s()} />}</Show>
            <Show when={props.kind !== "shape"}>
              <ShapesCard
                shapes={d().shapes}
                count={d().shapesCount}
                of={d().summary}
                withCollection={props.kind === "client"}
              />
            </Show>
            <MongoTimeline hourly={d().hourly} daily={d().daily} height={160} />
            <DurationCard detail={d()} />
            <TimeSplit metrics={d().summary} />
            <Show when={props.kind === "shape" && d().operations[0]}>
              {(slowest) => <CommandCard kind="query" index={slowest().row} title="Slowest run" />}
            </Show>
            <Show when={props.kind === "shape" || props.kind === "collection"}>
              <PlansCard plans={d().plans} count={d().plansCount} of={d().summary} />
            </Show>
            <Show when={props.kind === "client"}>
              <RankedCard
                title="Collections"
                rows={d().collections}
                count={d().collectionsCount}
                of={d().summary}
                label={collectionLabel}
                kind="collection"
              />
            </Show>
            <Show when={props.kind !== "client"}>
              <RankedCard
                title="Clients"
                rows={d().clients}
                count={d().clientsCount}
                of={d().summary}
                label={clientLabel}
                kind="client"
              />
            </Show>
            <RankedCard
              title="Users"
              rows={d().users}
              count={d().usersCount}
              of={d().summary}
              label={userLabel}
              kind="user"
            />
            <RunsCard operations={d().operations} />
          </div>
        )}
      </Show>
    </Loading>
  );
}
