import { For, Show } from "solid-js";
import { filterMongo, resetMongoFilters } from "../../hooks/useMongoParserWorker";
import { clientLabel, collectionLabel, ISSUE_LABELS } from "../../mongo/describe";
import { countActiveMongoFilters, MONGO_ISSUES, type MongoFilters } from "../../mongo/types";
import { mongoState, mongoStore, MONGO_VIEWS } from "../../store/mongoStore";
import { formatDate, formatMsTick } from "../../utils/format";
import {
  filterBarClass,
  FilterSelect,
  PickedChip,
  ResetButton,
  ToggleChip,
  ViewTabs,
} from "../ui/filters";
import { SearchInput, Segmented } from "../ui/primitives";
import { MODE_THEME } from "../ui/theme";
import { MONGO_VIEW_INFO } from "./views";

const { setActiveView } = mongoStore.getState();

const DURATIONS = [
  { label: () => "Any", ms: 0 },
  { label: () => `≥ ${formatMsTick(500)}`, ms: 500 },
  { label: () => `≥ ${formatMsTick(1000)}`, ms: 1000 },
  { label: () => `≥ ${formatMsTick(5000)}`, ms: 5000 },
];

export function MongoViewTabs() {
  return (
    <ViewTabs
      mode="mongo"
      label="MongoDB views"
      views={MONGO_VIEWS}
      info={MONGO_VIEW_INFO}
      active={mongoState.activeView}
      onSelect={setActiveView}
    />
  );
}

export function MongoFilterBar() {
  const filters = () => mongoState.filters;
  const options = () => mongoState.result?.options;
  const users = () => (mongoState.result?.users ?? []).filter((user) => user.name);

  return (
    <div class={filterBarClass}>
      <div class="flex flex-wrap items-center gap-2">
        <SearchInput
          label="Search field, collection, index or user"
          value={filters().search}
          onInput={(search) => filterMongo({ search })}
          ring={MODE_THEME.mongo.ring}
          shortcut
          class="min-w-56 flex-1 max-sm:w-full max-sm:flex-none"
        />
        <FieldSelect
          label="Collection"
          all="All collections"
          field="collection"
          options={(options()?.collections ?? []).map((ns) => ({
            value: ns,
            label: collectionLabel(ns),
          }))}
        />
        <FieldSelect
          label="Operation"
          all="All operations"
          field="operation"
          options={(options()?.operations ?? []).map((op) => ({ value: op, label: op }))}
        />
        <FieldSelect
          label="User"
          all="All users"
          field="user"
          options={users().map((user) => ({ value: user.name, label: user.name }))}
        />
        <FieldSelect
          label="Date"
          all="All days"
          field="date"
          options={(mongoState.result?.dates ?? []).map((date) => ({
            value: date,
            label: formatDate(date),
          }))}
        />
        <Segmented
          label="Minimum duration"
          value={String(filters().minDurationMs)}
          onChange={(ms) => filterMongo({ minDurationMs: Number(ms) })}
          activeClass={MODE_THEME.mongo.segActive}
          options={DURATIONS.map(({ label, ms }) => ({
            value: String(ms),
            label: label(),
            testId: `mongo-filter-duration-${ms}`,
          }))}
        />
      </div>
      <div class="flex min-h-7 flex-wrap items-center gap-1">
        <IssueChip issue="all" label="All" testId="mongo-filter-plan-all" />
        <For each={MONGO_ISSUES}>
          {(issue) => (
            <IssueChip
              issue={issue}
              label={ISSUE_LABELS[issue]}
              testId={`mongo-filter-plan-${issue}`}
            />
          )}
        </For>
        <Show when={filters().client !== "all"}>
          <PickedChip
            label={clientLabel(filters().client)}
            onRemove={() => filterMongo({ client: "all" })}
          />
        </Show>
        <ResetButton
          active={countActiveMongoFilters(filters())}
          onClick={resetMongoFilters}
          testId="mongo-reset-filters"
        />
      </div>
    </div>
  );
}

/** One problem as a toggle with its number of queries; hidden while the log has none. */
function IssueChip(props: { issue: MongoFilters["issue"]; label: string; testId: string }) {
  const active = () => mongoState.filters.issue === props.issue;
  const count = () => mongoState.result?.issues[props.issue].count ?? 0;
  return (
    <Show when={count() > 0 || active() || props.issue === "all"}>
      <ToggleChip
        mode="mongo"
        testId={props.testId}
        label={props.label}
        count={count()}
        active={active()}
        onClick={() => filterMongo({ issue: active() ? "all" : props.issue })}
      />
    </Show>
  );
}

/** Left out while there is nothing to choose between. */
function FieldSelect(props: {
  label: string;
  all: string;
  field: "collection" | "operation" | "user" | "date";
  options: { value: string; label: string }[];
}) {
  const value = () => mongoState.filters[props.field];
  return (
    <Show when={props.options.length > 1 || value() !== "all"}>
      <FilterSelect
        mode="mongo"
        label={props.label}
        value={value()}
        idle="all"
        onChange={(picked) => filterMongo({ [props.field]: picked })}
        options={[{ value: "all", label: props.all }, ...props.options]}
      />
    </Show>
  );
}
