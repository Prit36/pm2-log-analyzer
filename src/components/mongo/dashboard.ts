import { lazy } from "solid-js";
import { formatCompact } from "../../preferences/numbers";
import { MONGO_VIEWS, mongoState, mongoStore } from "../../store/mongoStore";
import { type Dashboard, viewNav } from "../ui/dashboard";
import { MONGO_VIEW_INFO } from "./views";

export const mongoDashboard: Dashboard = {
  kind: "mongo",
  title: () => MONGO_VIEW_INFO[mongoState.activeView].label,
  nav: viewNav(
    MONGO_VIEWS,
    MONGO_VIEW_INFO,
    () => mongoState.activeView,
    mongoStore.getState().setActiveView,
  ),
  summary: () => `${formatCompact(mongoState.result?.summary.count ?? 0)} slow queries`,
  Content: lazy(() => import("./MongoDashboard")),
  exportReport: async () => {
    const { exportMongoReport } = await import("../../export/mongo");
    await exportMongoReport();
  },
};
