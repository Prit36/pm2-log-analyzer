import { mongoState, type MongoActiveView } from "../../store/mongoStore";

/** Names and counts of the MongoDB views, for the sidebar, the phone tabs and the page title. */
export const MONGO_VIEW_INFO = {
  queries: { label: "Queries", count: () => mongoState.result?.shapes.length },
  operations: { label: "Slowest runs", count: () => undefined },
  indexes: { label: "Indexes", count: () => mongoState.result?.suggestions.length || undefined },
  collections: { label: "Collections", count: () => mongoState.result?.collections.length },
  users: { label: "Users", count: () => mongoState.result?.users.length },
  clients: { label: "Clients", count: () => mongoState.result?.clientCount },
  events: {
    label: "Server events",
    count: () =>
      mongoState.result?.events.reduce((sum, event) => sum + event.count, 0) || undefined,
  },
} satisfies Record<MongoActiveView, { label: string; count: () => number | undefined }>;
