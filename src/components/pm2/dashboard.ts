import { lazy } from "solid-js";
import { formatCompact } from "../../preferences/numbers";
import { pm2State } from "../../store/pm2Store";
import type { Dashboard } from "../ui/dashboard";

const scrollTo = (id: string) => () =>
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });

export const pm2Dashboard: Dashboard = {
  kind: "pm2",
  title: () => "API latency",
  nav: {
    active: () => "",
    items: [
      {
        key: "endpoints",
        label: "Endpoints",
        count: () => pm2State.result?.api.length ?? 0,
        onSelect: scrollTo("pm2-endpoints"),
      },
      { key: "charts", label: "Charts", onSelect: scrollTo("pm2-charts") },
      {
        key: "cron",
        label: "Cron jobs",
        count: () => pm2State.result?.cron.length ?? 0,
        isVisible: () => (pm2State.result?.cron.length ?? 0) > 0,
        onSelect: scrollTo("pm2-cron"),
      },
    ],
  },
  summary: () => `${formatCompact(pm2State.result?.summary.matched ?? 0)} requests`,
  Content: lazy(() => import("./Pm2Dashboard")),
  exportReport: async () => {
    const { exportPm2Report } = await import("../../export/pm2");
    await exportPm2Report();
  },
};
