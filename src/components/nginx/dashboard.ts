import { lazy } from "solid-js";
import { formatCompact } from "../../preferences/numbers";
import { NGINX_VIEWS, nginxState, nginxStore } from "../../store/nginxStore";
import { type Dashboard, viewNav } from "../ui/dashboard";
import { NGINX_VIEW_INFO } from "./views";

export const nginxDashboard: Dashboard = {
  kind: "nginx",
  title: () => NGINX_VIEW_INFO[nginxState.activeView].label,
  nav: viewNav(
    NGINX_VIEWS,
    NGINX_VIEW_INFO,
    () => nginxState.activeView,
    nginxStore.getState().setActiveView,
  ),
  summary: () => `${formatCompact(nginxState.result?.summary.count ?? 0)} requests`,
  Content: lazy(() => import("./NginxDashboard")),
  exportReport: async () => {
    const { exportNginxReport } = await import("../../export/nginx");
    await exportNginxReport();
  },
};
