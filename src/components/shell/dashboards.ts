import type { LogKind } from "../../logs/kind";
import { mongoDashboard } from "../mongo/dashboard";
import { nginxDashboard } from "../nginx/dashboard";
import { pm2Dashboard } from "../pm2/dashboard";
import type { Dashboard } from "../ui/dashboard";

export const DASHBOARDS: Record<LogKind, Dashboard> = {
  pm2: pm2Dashboard,
  mongo: mongoDashboard,
  nginx: nginxDashboard,
};
